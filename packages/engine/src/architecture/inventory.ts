import { posix } from 'node:path';
import { Worker } from 'node:worker_threads';
import { setImmediate } from 'node:timers/promises';
import type { SubsystemOwner } from '@relay-v3/contract';
import { checkPath, BATCH_BYTES, FRAME_BYTES, listTree, readBlobs, type BlobEntry } from '../git/blobs';
import { offlineGit } from '../git/git';
import { isReservedPath } from '../guardrails/paths';
import { readLivingDocsSnapshot } from '../files/docs';
import type { ScanRequest, ScanRow } from './scan-worker';

type Row<K> = Extract<ScanRow, { kind: K }>;
type File = {
  path: string; mode: string; blob: string | null;
  syntax: Row<'file'>['syntax'] | 'link' | 'submodule' | 'reserved' | 'oversized' | 'missing';
  lines: number; declaration: boolean; exported: boolean;
  sites: Row<'site'>['site'][]; operations: Row<'operation'>[];
};

const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(15_000)]);

// A request remains outstanding until every result page has been consumed.
function exchange(worker: Worker, request: ScanRequest, signal: AbortSignal, visit: (row: ScanRow) => void) {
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
    function receive(rows: ScanRow[] | null) {
      if (!rows) return finish();
      try {
        rows.forEach(visit);
        worker.postMessage(null);
      } catch (error) { finish(error); }
    }
    signal.addEventListener('abort', abort, { once: true });
    worker.on('message', receive).once('error', finish).once('exit', exited);
    try { worker.postMessage(request); } catch (error) { finish(error); }
  });
}

function* batches(files: BlobEntry[]) {
  let batch: BlobEntry[] = [];
  let size = 0;
  for (const file of files) {
    const bytes = file.size + FRAME_BYTES + 128 + file.path.length * 2;
    if (batch.length && (size + bytes > BATCH_BYTES - 1024 || batch.length >= 2048)) {
      yield batch;
      size = 0;
      batch = [];
    }
    size += bytes;
    batch.push(file);
  }
  if (batch.length) yield batch;
}

type Input = {
  repo: string; pin: string; owners: readonly SubsystemOwner[] | null; recordsDir?: string;
  signal: AbortSignal; workerUrl?: URL;
};

async function listFiles(repo: string, pin: string, signal: AbortSignal) {
  // listTree rejects missing sizes and partial output. Never substitute the
  // checkout, or publish an empty inventory when an object is unavailable.
  const entries = await listTree(repo, pin, deadline(signal), Number.MAX_SAFE_INTEGER - 1).catch((cause: unknown) => {
    signal.throwIfAborted();
    throw new Error('Cannot read the complete pinned Git tree. Check that all objects are available locally.', { cause });
  });
  const files = new Map<string, File>();
  const parts = new Map<string, Row<'part'>>();
  const regular: BlobEntry[] = [];
  for (const entry of entries) {
    const { path, mode } = entry;
    const syntax = isReservedPath(path) ? 'reserved' : mode === '120000' ? 'link' : mode === '160000' ? 'submodule'
      : 'size' in entry && entry.size > 2 * 1024 * 1024 ? 'oversized' : 'missing';
    files.set(path, { path, mode, blob: 'oid' in entry ? entry.oid : null, syntax,
      lines: 0, declaration: false, exported: false, sites: [], operations: [] });
    if ('oid' in entry && syntax === 'missing') regular.push(entry);
    if (files.size % 1024 === 0) await setImmediate(undefined, { signal });
  }
  return { files, regular, parts };
}

export async function scanInventory({ repo, pin, signal, recordsDir, owners, workerUrl }: Input) {
  const { files, regular, parts } = await listFiles(repo, pin, signal);
  const worker = new Worker(workerUrl ?? new URL('./relay-audit-scan.mjs', import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  const configs = new Set<string>();
  const send = (request: ScanRequest) => exchange(worker, request, deadline(signal), row => {
    switch (row.kind) {
      case 'config': configs.add(row.path); break;
      case 'part': parts.set(row.path, row); break;
      case 'file': Object.assign(files.get(row.path)!, row); break;
      case 'site': files.get(row.site.path)!.sites.push(row.site); break;
      case 'operation': files.get(row.path)!.operations.push(row); break;
    }
  });
  async function read(kind: 'source' | 'config', selected: BlobEntry[]) {
    for (const group of batches(selected)) {
      const input: Extract<ScanRequest, { files: unknown }> = { kind, files: [] };
      await readBlobs(repo, group, deadline(signal), (path, bytes) => {
        input.files.push({ path, oid: files.get(path)!.blob!, bytes });
      });
      await send(input);
    }
  }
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
      await read('config', requested);
    }
    remaining.clear();
    await read('source', regular);
    await send({ kind: 'finish' });
  } finally {
    await worker.terminate();
  }
  const docs = recordsDir ? await checkDocs(recordsDir, files, signal) : null;
  const history = await readHistory(repo, pin, signal);
  signal.throwIfAborted();
  const gaps = [...files.values()].filter(f => ['oversized', 'undecodable', 'missing'].includes(f.syntax));
  return { pin, files, parts, owners, docs, history, gaps };
}

function docTarget(raw: string, docPath: string, files: Map<string, File>) {
  const [, name, start, end] = /^(.*?)(?:(?:#L|:)(\d+)(?:-L?(\d+))?)?$/.exec(raw)!;
  let target = name!.split(/[?#]/)[0]!;
  if (!target) return null;
  try { target = decodeURIComponent(target); } catch { target = raw; }
  const external = /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target);
  if (external) return { target: raw, external, start, end };
  target = posix.normalize(target.replace(/^\//, '')).replace(/\/$/, '');
  if (!files.has(target) && /^\.\.?\//.test(raw)) target = posix.join(posix.dirname(docPath), target);
  return { target, external, start, end };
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
  const links: { doc: string; hash: string; line: number; raw: string; target: string; status: string }[] = [];
  const suffixes = new Map<string, string | null>();
  const directories = new Set<string>();
  for (const path of files.keys()) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      directories.add(path.slice(0, i));
      const suffix = path.slice(i + 1);
      suffixes.set(suffix, suffixes.has(suffix) ? null : path);
    }
  }
  function statusOf({ target, start, end, external }: NonNullable<ReturnType<typeof docTarget>>) {
    if (external) return 'external';
    if (target === '..' || target.startsWith('../')) return 'unsafe';
    const file = files.get(target);
    if (file) return rangeStatus(file, start, end);
    if (directories.has(target)) return 'current';
    if (!suffixes.has(target)) return 'missing';
    return suffixes.get(target) ? 'candidate' : 'ambiguous';
  }
  const snapshot = await readLivingDocsSnapshot(recordsDir, batch => {
    for (const doc of batch) {
      signal.throwIfAborted();
      for (const [index, line] of doc.body.split('\n').entries()) {
        for (const raw of docReferences(line, files)) {
          const ref = docTarget(raw, doc.path, files);
          if (ref) links.push({ doc: doc.path, hash: doc.hash, line: index + 1, raw, target: ref.target, status: statusOf(ref) });
        }
      }
    }
  });
  return { ...snapshot, links };
}

// Read raw first-parent objects through the offline Git boundary. Only differing
// subtrees need decoding. Git tree records are mode SP path NUL binary-object-id.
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

type Tree = Map<string, Entry>;
function treeEntries(data: Buffer, width: number) {
  const entries: Tree = new Map();
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(32, offset);
    const end = data.indexOf(0, space + 1);
    if (space < 0 || end < 0 || end + 1 + width > data.length) throw new Error('Invalid history tree');
    const name = data.toString('utf8', space + 1, end);
    checkPath(name);
    entries.set(name, { mode: data.toString('ascii', offset, space), oid: data.toString('hex', end + 1, end + 1 + width) });
    offset = end + 1 + width;
  }
  return entries;
}

type Delta = { prefix: string; before: string | undefined; after: string | undefined; commit: number };
type Visit = (commit: number, path: string) => void;
function compareTrees({ prefix, before, after, commit }: Delta, trees: Map<string, Tree>, queue: Delta[], visit: Visit) {
  const left = trees.get(before ?? '') ?? new Map<string, Entry>();
  const right = trees.get(after ?? '') ?? new Map<string, Entry>();
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(name);
    const b = right.get(name);
    if (a && b && a.mode === b.mode && a.oid === b.oid) continue;
    const path = prefix + name;
    if (!isReservedPath(path)) change(path, commit, a, b, queue, visit);
  }
}

type Entry = { mode: string; oid: string };
function change(path: string, commit: number, a: Entry | undefined, b: Entry | undefined, queue: Delta[], visit: Visit) {
  const oldDir = a?.mode === '40000';
  const newDir = b?.mode === '40000';
  if (oldDir || newDir) queue.push({ prefix: path + '/', commit,
    before: oldDir ? a.oid : undefined, after: newDir ? b.oid : undefined });
  if ((a && !oldDir) || (b && !newDir)) visit(commit, path);
}

async function touches(repo: string, queue: Delta[], signal: AbortSignal, visit: (commit: number, path: string) => void) {
  while (queue.length) {
    const group = queue.splice(-64);
    const ids = new Set<string>();
    for (const { before, after } of group) {
      if (before) ids.add(before);
      if (after) ids.add(after);
    }
    const trees = new Map<string, Tree>();
    for (const obj of await objects(repo, [...ids], signal)) {
      if (obj?.kind !== 'tree') throw new Error('Missing history tree');
      trees.set(obj.oid, treeEntries(obj.data, obj.oid.length / 2));
    }
    for (const delta of group) compareTrees(delta, trees, queue, visit);
    await setImmediate(undefined, { signal });
  }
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
  const queue: Delta[] = [];
  const small: string[][] = [];
  for (let i = 0; i < page.length - 1 && next; i++) {
    const root = roots[i];
    if (!root || page[i]?.oid !== next) throw new Error('Missing history commit');
    next = root.parent;
    if (next && !roots[i + 1]) { complete = false; next = undefined; break; }
    const before = roots[i + 1]?.tree;
    if (root.tree !== before) queue.push({ prefix: '', before, after: root.tree, commit: i });
    small.push([]);
  }
  return { next, complete, small, queue };
}

async function readHistory(repo: string, pin: string, signal: AbortSignal) {
  const edits = new Map<string, number>();
  const pairs = new Map<string, number>();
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
  } catch {
    signal.throwIfAborted();
    complete = false;
  }
  return { complete, commits, edits, pairs };
}
