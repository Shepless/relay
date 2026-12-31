import { randomUUID } from 'node:crypto';
import { openSync, readSync, writeSync, closeSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deserialize, serialize } from 'node:v8';
import { join, posix } from 'node:path';
import { Worker } from 'node:worker_threads';
import { setImmediate } from 'node:timers/promises';
import type { SubsystemOwner } from '@relay-v3/contract';
import { checkPath, BATCH_BYTES, FRAME_BYTES, treePages, blobChunks, readBlobs, type BlobEntry } from '../git/blobs';
import { offlineGit } from '../git/git';
import { isReservedPath } from '../guardrails/paths';
import { readLivingDocsSnapshot } from '../files/docs';
import type { ScanRequest, ScanRow } from './scan-worker';

type Row<K> = Extract<ScanRow, { kind: K }>;
type File = {
  path: string; mode: string; blob: string | null; size: number;
  syntax: Row<'file'>['syntax'] | 'link' | 'submodule' | 'reserved' | 'missing';
  lines: number; declaration: boolean; exported: boolean;
  sites: Postings<Row<'site'>['site']>; operations: Operations;
};

type Block = { offset: number; size: number };

// Private, unlinked scratch file. Only page offsets survive acknowledgements.
// The inventory owns the handle until its caller finishes consuming evidence.
function staging() {
  const path = join(tmpdir(), 'relay-scan-' + randomUUID());
  const fd = openSync(path, 'wx+', 0o600);
  try { unlinkSync(path); } catch (error) { closeSync(fd); throw error; }
  let end = 0;
  let closed = false;
  function put(bytes: Buffer) {
    const offset = end;
    while (end - offset < bytes.length) {
      const written = writeSync(fd, bytes, end - offset, bytes.length - (end - offset), end);
      if (!written) throw new Error('Cannot stage scan data');
      end += written;
    }
    return { offset, size: bytes.length };
  }
  function read({ offset, size }: Block, buffer: Buffer = Buffer.allocUnsafe(size)) {
    if (closed) throw new Error('Scan evidence is closed');
    for (let at = 0; at < size;) {
      const n = readSync(fd, buffer, at, size - at, offset + at);
      if (!n) throw new Error('Incomplete staged scan data');
      at += n;
    }
    return buffer;
  }
  return { put, read, close() { if (!closed) closeSync(fd); closed = true; } };
}
type Stage = ReturnType<typeof staging>;

class Postings<T> {
  private blocks: Block[] = [];
  length = 0;
  constructor(private stage: Stage) {}
  append(items: T[]) {
    if (!items.length) return;
    this.blocks.push(this.stage.put(serialize(items)));
    this.length += items.length;
  }
  *pages() {
    for (const block of this.blocks) yield deserialize(this.stage.read(block)) as T[];
  }
  *[Symbol.iterator]() {
    for (const items of this.pages()) yield* items;
  }
  some(test: (value: T) => boolean) {
    for (const value of this) if (test(value)) return true;
    return false;
  }
}

// A name imported in one window can be called or redeclared in another. Link
// calls while reading, after the worker has seen the complete file.
class Operations extends Postings<Row<'operation'>> {
  bindings: Postings<Row<'binding'>>;
  constructor(stage: Stage) {
    super(stage);
    this.bindings = new Postings(stage);
  }
  override *pages() {
    const names = new Map(Array.from(this.bindings, row => [row.name, row]));
    for (const items of super.pages()) {
      yield items.map(op => {
        const bound = op.operation === 'call' ? names.get(op.name.split('.', 1)[0]!) : undefined;
        return bound ? { ...op, targetSite: bound.targetSite, binding: bound.binding } : op;
      });
    }
  }
}

const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(15_000)]);

// A request remains outstanding until every result page has been consumed.
function exchange(worker: Worker, request: ScanRequest, signal: AbortSignal, visit: (rows: ScanRow[]) => void, config: (path: string) => void) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    function finish(error?: unknown) {
      worker.off('message', receive).off('error', finish).off('exit', exited);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    }
    const abort = () => finish(signal.reason);
    const exited = () => finish(new Error('Scan worker stopped before completing the batch'));
    function receive(rows: ScanRow[] | string | null) {
      if (!rows) return finish();
      try {
        if (typeof rows === 'string') return config(rows);
        visit(rows);
        worker.postMessage(null);
      } catch (error) { finish(error); }
    }
    signal.addEventListener('abort', abort, { once: true });
    worker.on('message', receive).once('error', finish).once('exit', exited);
    try { worker.postMessage(request); } catch (error) { finish(error); }
  });
}

const sourceWindow = 128 * 1024;
// Bounds one Git process. Its bodies still reach the worker one chunk at a time.
const streamBytes = 64 * 1024 * 1024;
function* batches(files: BlobEntry[], limit = BATCH_BYTES - 1024) {
  let batch: BlobEntry[] = [];
  let size = 0;
  for (const file of files) {
    if (file.size > limit) {
      if (batch.length) yield batch;
      yield [file];
      batch = [];
      size = 0;
      continue;
    }
    const bytes = file.size + FRAME_BYTES + 128 + file.path.length * 2;
    if (batch.length && (size + bytes > limit || batch.length >= 2048)) {
      yield batch;
      size = 0;
      batch = [];
    }
    size += bytes;
    batch.push(file);
  }
  if (batch.length) yield batch;
}

type TreePage = ReturnType<typeof treePages> extends AsyncGenerator<infer Page> ? Page : never;
type Input = {
  repo: string; pin: string; owners: readonly SubsystemOwner[] | null; recordsDir?: string;
  signal: AbortSignal; workerUrl?: URL;
  // The caller can retain acknowledged pages with its run across interruptions.
  progress?: {
    read(pin: string): AsyncIterable<TreePage>;
    append(page: TreePage): Promise<void>;
  };
};

async function* listingPages({ repo, pin, signal, progress }: Input) {
  let resume = { pin, count: 0 };
  if (progress) {
    for await (const page of progress.read(pin)) {
      signal.throwIfAborted();
      if (page.cursor.pin !== pin || page.cursor.count !== resume.count + page.entries.length || !page.entries.length) {
        throw new Error('Invalid pinned tree checkpoint');
      }
      resume = page.cursor;
      yield page;
    }
  }
  for await (const page of treePages(repo, pin, signal, resume)) {
    await progress?.append(page);
    yield page;
  }
}

async function listFiles(input: Input, stage: Stage) {
  const { signal } = input;
  const files = new Map<string, File>();
  const parts = new Map<string, Row<'part'>>();
  const regular: BlobEntry[] = [];
  try {
    for await (const { entries } of listingPages(input)) {
      for (const entry of entries) {
        const { path, mode } = entry;
        const syntax = isReservedPath(path) ? 'reserved' : mode === '120000' ? 'link' : mode === '160000' ? 'submodule' : 'missing';
        files.set(path, { path, mode, blob: 'oid' in entry ? entry.oid : null,
          size: 'oid' in entry ? entry.size : 0, syntax,
          lines: 0, declaration: false, exported: false, sites: new Postings(stage), operations: new Operations(stage) });
        if ('oid' in entry && syntax === 'missing') regular.push(entry);
      }
      await setImmediate(undefined, { signal });
    }
  } catch (cause) {
    signal.throwIfAborted();
    throw new Error('Cannot read the complete pinned Git tree. Check that all objects are available locally.', { cause });
  }
  return { files, regular, parts };
}

type Listing = Awaited<ReturnType<typeof listFiles>>;
function collect<T>(groups: Map<string, T[]>, path: string, row: T) {
  const group = groups.get(path) ?? [];
  group.push(row);
  groups.set(path, group);
}

function writer({ files, parts }: Listing, stage: Stage) {
  const configs = new Set<string>();
  const deferred = new Postings<Row<'site'>['site']>(stage);
  function visit(rows: ScanRow[]) {
    const sites = new Map<string, Row<'site'>['site'][]>();
    const operations = new Map<string, Row<'operation'>[]>();
    const bindings = new Map<string, Row<'binding'>[]>();
    const pending: Row<'site'>['site'][] = [];
    for (const row of rows) {
      switch (row.kind) {
        case 'config': configs.add(row.path); break;
        case 'part': parts.set(row.path, row); break;
        case 'file': Object.assign(files.get(row.path)!, row); break;
        case 'pending': pending.push(row.site); break;
        case 'site': collect(sites, row.site.path, row.site); break;
        case 'operation': collect(operations, row.path, row); break;
        case 'binding': collect(bindings, row.path, row); break;
      }
    }
    deferred.append(pending);
    for (const [path, items] of sites) files.get(path)!.sites.append(items);
    for (const [path, items] of operations) files.get(path)!.operations.append(items);
    for (const [path, items] of bindings) files.get(path)!.operations.bindings.append(items);
  }
  return { configs, deferred, visit };
}

async function sources(input: Input, listing: Listing, send: (request: ScanRequest) => Promise<void>, stage: Stage) {
  const { repo, signal } = input;
  for (const group of batches(listing.regular.filter(file => file.size <= sourceWindow))) {
    const request: Extract<ScanRequest, { files: unknown }> = { kind: 'source', files: [] };
    await readBlobs(repo, group, deadline(signal), (path, bytes) => {
      request.files.push({ path, oid: listing.files.get(path)!.blob!, bytes });
    });
    await send(request);
  }
  for (const group of batches(listing.regular.filter(file => file.size > sourceWindow), streamBytes)) {
    for await (const { file: { path, oid }, bytes, last } of blobChunks(repo, group, signal)) {
      await send({ kind: 'chunk', path, oid, bytes, last });
      const result = listing.files.get(path)!;
      if (last && (result.syntax === 'binary' || result.syntax === 'undecodable')) {
        result.operations = new Operations(stage);
        result.sites = new Postings(stage);
      }
    }
  }
}

// The resolver requires one complete text value per manifest. A manifest
// beyond that window must not block scanning the file as ordinary source.
async function stageConfigs(input: Input, group: BlobEntry[], stage: Stage, manifests: Map<string, Block | null>) {
  const file = group[0]!;
  if (file.size + FRAME_BYTES > BATCH_BYTES) {
    manifests.set(file.path, null);
    return;
  }
  await readBlobs(input.repo, group, deadline(input.signal), (path, bytes) => manifests.set(path, stage.put(bytes)));
}

async function scan(input: Input, listing: Listing, stage: Stage) {
  const { signal, owners, workerUrl } = input;
  const { regular } = listing;
  const { configs, deferred, visit } = writer(listing, stage);
  // Discovery has a synchronous readText interface. Serve one requested
  // manifest at a time from staging through a reusable shared buffer.
  const manifests = new Map<string, Block | null>();
  const buffer = new SharedArrayBuffer(BATCH_BYTES + 4);
  const status = new Int32Array(buffer, 0, 1);
  function config(path: string) {
    const block = manifests.get(path);
    if (block) stage.read(block, Buffer.from(buffer, 4, block.size));
    Atomics.store(status, 0, block ? block.size + 1 : -1);
    Atomics.notify(status, 0);
  }
  const worker = new Worker(workerUrl ?? new URL('./relay-audit-scan.mjs', import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 256 }, workerData: buffer,
  });
  const send = (request: ScanRequest) => exchange(worker, request, deadline(signal), visit, config);
  try {
    for (const group of batches(regular)) await send({ kind: 'paths', paths: group.map(f => f.path) });
    const remaining = new Map(regular.map(file => [file.path, file]));
    for (;;) {
      await send({ kind: 'index', owners: owners ?? [] });
      if (!configs.size) break;
      const requested = [...configs].map(path => {
        const file = remaining.get(path);
        if (!file) throw new Error('Cannot resolve a pinned configuration file');
        remaining.delete(path);
        return file;
      });
      configs.clear();
      for (const group of batches(requested)) {
        await stageConfigs(input, group, stage, manifests);
        await send({ kind: 'config', paths: group.map(f => f.path) });
      }
    }
    remaining.clear();
    const unsupported = [...manifests].filter(([, block]) => !block);
    manifests.clear();
    await sources(input, listing, send, stage);
    for (const [path] of unsupported) listing.files.get(path)!.syntax = 'unsupported';
    for (const page of deferred.pages()) {
      const sites = page.filter(site => listing.files.get(site.path)!.syntax === 'known');
      if (sites.length) await send({ kind: 'resolve', sites });
    }
  } finally {
    await worker.terminate();
  }
}

export async function scanInventory(input: Input) {
  const { repo, pin, signal, recordsDir, owners } = input;
  const stage = staging();
  try {
    const listing = await listFiles(input, stage);
    const { files, parts } = listing;
    await scan(input, listing, stage);
    const docs = recordsDir ? await checkDocs(recordsDir, files, signal) : null;
    const history = await readHistory(repo, pin, signal);
    signal.throwIfAborted();
    const gaps = [...files.values()].filter(f => ['unsupported', 'undecodable', 'missing'].includes(f.syntax));
    return { pin, files, parts, owners, docs, history, gaps, close: stage.close };
  } catch (error) {
    stage.close();
    throw error;
  }
}

function docTarget(raw: string, docPath: string) {
  const [, name, start, end] = /^(.*?)(?:(?:#L|:)(\d+)(?:-L?(\d+))?)?$/.exec(raw)!;
  let target = name!.split(/[?#]/)[0]!;
  if (!target) return null;
  try { target = decodeURIComponent(target); } catch { target = raw; }
  const external = /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target);
  if (external) return { target: raw, external, start, end };
  const relative = /^\.\.?\//.test(target);
  target = posix.normalize(target.replace(/^\//, '')).replace(/\/$/, '');
  if (relative) target = posix.join(posix.dirname(docPath), target);
  return { target, external, start, end, relative };
}

function rangeStatus(file: File, start?: string, end?: string) {
  if (!start) return 'current';
  if (!['known', 'generic'].includes(file.syntax)) return 'unknown';
  return +start < 1 || +(end ?? start) < +start || +(end ?? start) > file.lines ? 'invalid_range' : 'current';
}

// Keep URLs whole so their pathname cannot be mistaken for a repository file.
function* docReferences(line: string, files: Map<string, File>) {
  const pattern = /\]\(\s*(?:<([^>]+)>|([^\s)]+))|\x60([^\x60\s]+)\x60|https?:\/\/[^\s]+|(?<![\w/.:])((?:[\w.-]+\/)+[\w.-]+(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)?)/g;
  for (const match of line.matchAll(pattern)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4]?.replace(/\.$/, '');
    if (raw && (!match[3] || /[/.]/.test(raw) || files.has(raw))) yield raw;
  }
}

async function checkDocs(recordsDir: string, files: Map<string, File>, signal: AbortSignal) {
  const links: { doc: string; hash: string; line: number; raw: string; target: string; responsibility: string | null; status: string }[] = [];
  const suffixes = new Map<string, string | null>();
  const directories = new Set<string>();
  for (const path of files.keys()) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      directories.add(path.slice(0, i));
      const suffix = path.slice(i + 1);
      suffixes.set(suffix, suffixes.has(suffix) ? null : path);
    }
  }
  function statusOf({ target, start, end, external, relative }: NonNullable<ReturnType<typeof docTarget>>) {
    if (external) return 'external';
    if (target === '..' || target.startsWith('../')) return 'unsafe';
    const file = files.get(target);
    if (file) return rangeStatus(file, start, end);
    if (directories.has(target)) return 'current';
    if (relative || !suffixes.has(target)) return 'missing';
    return suffixes.get(target) ? 'candidate' : 'ambiguous';
  }
  const snapshot = await readLivingDocsSnapshot(recordsDir, batch => {
    for (const doc of batch) {
      signal.throwIfAborted();
      for (const [index, line] of doc.body.split('\n').entries()) {
        const responsibility = /^\s*(?:[-*]\s*)?([^:[\x60]+?):\s*(?=\[|\x60)/.exec(line)?.[1]?.trim() ?? null;
        for (const raw of docReferences(line, files)) {
          const ref = docTarget(raw, doc.path);
          if (ref) links.push({ doc: doc.path, hash: doc.hash, line: index + 1, raw, responsibility, target: ref.target, status: statusOf(ref) });
        }
      }
    }
  });
  return { ...snapshot, links };
}

// Read first-parent commit headers without running a revision walk over the checkout.
async function objects(repo: string, names: string[], signal: AbortSignal) {
  const bytes = await offlineGit.batch(repo, deadline(signal), names.join('\n') + '\n', BATCH_BYTES);
  let offset = 0;
  return names.map(name => {
    const newline = bytes.indexOf(10, offset);
    const header = bytes.toString('ascii', offset, newline);
    offset = newline + 1;
    if (header === name + ' missing') return null;
    const [, oid, kind, size] = /^([a-f0-9]{40,64}) (tree|commit) (\d+)$/.exec(header) ?? [];
    if (!oid || !size || bytes[offset + +size] !== 10) throw new Error('Incomplete history object');
    const data = bytes.subarray(offset, offset + +size);
    offset += +size + 1;
    return { oid, kind, data };
  });
}

// Explicit first parents make merges comparable. Raw metadata frames distinguish
// commit IDs from filenames, even when the filename itself looks like a hash.
type Change = { oid: string; parent: string | undefined; commit: number };
async function touches(repo: string, queue: Change[], signal: AbortSignal, visit: (commit: number, path: string) => void) {
  if (!queue.length) return;
  const input = queue.map(c => c.oid + (c.parent ? ' ' + c.parent : '') + '\n').join('');
  let index = -1;
  let path = false;
  for await (const rows of offlineGit.changes(repo, input, signal)) {
    for (const row of rows) {
      if (path) {
        checkPath(row);
        if (!isReservedPath(row)) visit(queue[index]!.commit, row);
        path = false;
      } else if (index >= 0 && row.startsWith(':')) path = true;
      else if (queue[++index]?.oid !== row) throw new Error('Unexpected history commit');
    }
    await setImmediate(undefined, { signal });
  }
  if (path || index + 1 !== queue.length) throw new Error('Incomplete history changes');
}

function historyPage(page: Awaited<ReturnType<typeof objects>>, next: string | undefined) {
  const roots = page.map(obj => {
    if (obj?.kind !== 'commit') return null;
    const header = obj.data.toString('ascii', 0, 150);
    const tree = /^tree ([a-f0-9]+)\n/.exec(header)?.[1];
    if (!tree) throw new Error('Missing commit tree');
    return { tree, parent: /\nparent ([a-f0-9]+)\n/.exec(header)?.[1] };
  });
  let complete = true;
  const queue: Change[] = [];
  const small: string[][] = [];
  for (let i = 0; i < page.length - 1 && next; i++) {
    const root = roots[i];
    if (!root || page[i]?.oid !== next) throw new Error('Missing history commit');
    next = root.parent;
    if (next && !roots[i + 1]) { complete = false; next = undefined; break; }
    const before = roots[i + 1]?.tree;
    if (root.tree !== before) queue.push({ oid: page[i]!.oid, parent: root.parent, commit: i });
    small.push([]);
  }
  return { next, complete, small, queue, reason: complete ? null : 'Missing first-parent commit' };
}

async function readHistory(repo: string, pin: string, signal: AbortSignal) {
  const edits = new Map<string, number>();
  const pairs = new Map<string, number>();
  let reason: string | null = null;
  let commits = 0;
  let next: string | undefined = pin;
  let complete = true;
  try {
    while (next && commits < 500) {
      const length = Math.min(32, 500 - commits);
      const page = await objects(repo, Array.from({ length: length + 1 }, (_, i) => next + '~' + i), signal);
      const batch = historyPage(page, next);
      const { small, queue } = batch;
      next = batch.next;
      complete = batch.complete;
      reason = batch.reason;
      const pageEdits = new Map<string, number>();
      await touches(repo, queue, signal, (commit, path) => {
        pageEdits.set(path, (pageEdits.get(path) ?? 0) + 1);
        const paths = small[commit]!;
        if (paths.length <= 30) paths.push(path);
      });
      for (const [path, n] of pageEdits) edits.set(path, (edits.get(path) ?? 0) + n);
      for (const paths of small) {
        if (paths.length > 30) continue;
        paths.sort();
        for (let i = 0; i < paths.length; i++) {
          for (let j = i + 1; j < paths.length; j++) {
            const key = paths[i] + '\0' + paths[j];
            pairs.set(key, (pairs.get(key) ?? 0) + 1);
          }
        }
      }
      commits += small.length;
    }
  } catch (error) {
    signal.throwIfAborted();
    reason = error instanceof Error ? error.message : String(error);
    complete = false;
  }
  return { complete, reason, commits, edits, pairs };
}
