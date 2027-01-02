import { subsystemOwners, type SubsystemOwner } from '@relay-v3/contract';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { BATCH_BYTES, FRAME_BYTES, listTree, readBlobs, type BlobEntry } from '../git/blobs';
import { progressDeadline } from '../git/deadline';
import { offlineGit } from '../git/git';
import { matchSource } from './match';
import { isReservedPath, isTestOrFixturePath } from './paths';
import { DEFAULT_MAX_FILES, spreadAcrossFolders } from './sampling';

const MAX_ROWS = 15;
const MAX_SAMPLES = 256;
const metadata = /(?:^|\/)(?:\.git(?:ignore|attributes|modules|keep)?|\.editorconfig|(?:readme|licen[cs]e|changelog)(?:\.txt)?|[^/]*\.(?:md|rst|lock))$/i;
const hostingMetadata = /^\.(?:github|gitlab)\/CODEOWNERS$/i;
const nonCode = /\.config\.[^/]+$|(?:^|\/)Dockerfile[^/]*$|\.(?:html|css|scss|svg|json|ya?ml|toml|xml)$/i;

type Draft = { hasCode: boolean; rows: SubsystemOwner[] } | { hasCode: null; rows: []; error: string };

function skipDraftPath(path: string) {
  return isReservedPath(path) || isTestOrFixturePath(path) || nonCode.test(path) || metadata.test(path) || hostingMetadata.test(path);
}

async function sample(repo: string, target: string, signal: AbortSignal, progress: () => void) {
  const base = target === 'HEAD' ? await offlineGit.head(repo, signal) : target;
  if (base === null) return { files: [], incomplete: false };
  const tree = await listTree(repo, base, signal, DEFAULT_MAX_FILES);
  const entries = new Map<string, BlobEntry>();
  for (const entry of tree) {
    if (!('oid' in entry) || skipDraftPath(entry.path)) continue;
    if (entry.path.split('/').length > 128) throw new Error('Invalid tree entry');
    if (entry.size) entries.set(entry.path, entry);
  }
  const selected = [];
  let budget = BATCH_BYTES;
  for (const path of spreadAcrossFolders([...entries.keys()])) {
    const entry = entries.get(path)!;
    if (entry.size + FRAME_BYTES > budget) continue;
    selected.push(entry);
    budget -= entry.size + FRAME_BYTES;
    if (selected.length === MAX_SAMPLES) break;
  }
  const incomplete = tree.length > DEFAULT_MAX_FILES || selected.length < entries.size;
  const files: { path: string; bytes: Buffer }[] = [];
  progress();
  await readBlobs(repo, selected, signal, (path, bytes) => {
    progress();
    if (!bytes.includes(0) && isUtf8(bytes)) files.push({ path, bytes });
  });
  return { files, incomplete };
}

const commonImport = /^(?:\.{1,2}\/|(?:vitest|@vitest|jest|@jest|pytest|unittest|mocha|chai|node:test|bun:test)(?:[/.]|$))/;
const commonConstructors = new Set([
  'Object', 'Array', 'Boolean', 'Number', 'String', 'Function', 'RegExp', 'Date', 'Promise', 'Proxy',
  'Set', 'Map', 'WeakMap', 'WeakSet', 'WeakRef', 'FinalizationRegistry',
  'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
  'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Buffer', 'Uint8ClampedArray', 'Uint8Array', 'Uint16Array',
  'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Float16Array', 'Float32Array', 'Float64Array',
  'BigInt64Array', 'BigUint64Array', 'URL', 'URLSearchParams', 'AbortController', 'TextEncoder', 'TextDecoder',
  'Request', 'Response', 'Headers', 'FormData', 'Blob', 'File', 'Event', 'EventTarget', 'CustomEvent',
]);

// These are hints only. The guard matcher rejects declarations, comments and quoted examples.
function witnessed(path: string, text: string) {
  const hints = new Set<string>();
  const candidates = /\b(?:import|from|require)\b\s*\(?\s*['"]?([@\w./:-]+)|\bnew\s+([\w$]+(?:(?:\.|::)[\w$]+){0,8})\s*\(/g;
  for (const [, moduleName, constructor] of text.matchAll(candidates)) {
    if (moduleName && !commonImport.test(moduleName)) hints.add('import ' + moduleName);
    if (constructor && !constructor.startsWith('Intl.') && !commonConstructors.has(constructor)) hints.add('new ' + constructor + '(');
    if (hints.size >= 64) break;
  }
  const { occurrences } = matchSource(path, text, [...hints].filter(hint => hint.length <= 160));
  const rank = (pattern: string) => pattern.startsWith('import ') ? 0 : 1;
  return [...new Set(occurrences.map(hit => hit.pattern))].sort((a, b) => rank(a) - rank(b));
}

function ownerFor(path: string, root: string, text: string, used: ReadonlySet<string>) {
  const area = root.replace(/\/$/, '').replaceAll('/', ' / ');
  const id = createHash('sha256').update(root).digest('hex');
  for (const pattern of witnessed(path, text)) {
    if (used.has(pattern)) continue;
    const job = area + ' · ' + pattern.replace(/\($/, '');
    const row = { id, job, paths: [root], protectedPatterns: [pattern], pureRoots: [] };
    if (subsystemOwners.safeParse([row]).ok) return { row, pattern };
  }
}

function folderOf(path: string) {
  return path.slice(0, path.lastIndexOf('/') + 1) || path;
}

async function propose(files: { path: string; bytes: Buffer }[], signal: AbortSignal, progress: () => void) {
  const rows: SubsystemOwner[] = [];
  const used = new Set<string>();
  const counts = new Map<string, number>();
  for (const { path } of files) {
    const folder = folderOf(path);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  const covered = new Set<string>();
  const remaining: typeof files = [];
  let hasCode = false;
  // Give each folder a chance before filling spare slots with sibling modules.
  for (const pass of [files, remaining]) {
    for (const file of pass) {
      const { path, bytes } = file;
      const folder = folderOf(path);
      if (pass === files && covered.has(folder)) {
        remaining.push(file);
        continue;
      }
      await setImmediate();
      signal.throwIfAborted();
      progress();
      const text = bytes.toString('utf8', 0, 16 * 1024);
      if (!text.trim() && !bytes.toString('utf8').trim()) continue;
      hasCode = true;
      const root = counts.get(folder) === 1 ? folder : path;
      const owner = ownerFor(path, root, text, used);
      if (!owner) continue;
      rows.push(owner.row);
      covered.add(folder);
      used.add(owner.pattern);
      if (rows.length === MAX_ROWS) return { hasCode, rows };
    }
  }
  return { hasCode, rows };
}

/** Draft from the current commit or a pinned target. Only a complete negative scan can defer setup. */
export async function draftOwners(repo: string, target = 'HEAD', signal?: AbortSignal): Promise<Draft> {
  const deadline = progressDeadline(signal);
  const stop = deadline.signal;
  try {
    stop.throwIfAborted();
    const { files, incomplete } = await sample(repo, target, stop, deadline.progress);
    const result = await propose(files, stop, deadline.progress);
    stop.throwIfAborted();
    if (!result.hasCode && incomplete) throw new Error('Incomplete scan');
    return result;
  } catch {
    signal?.throwIfAborted();
    return { hasCode: null, rows: [], error: deadline.expired.aborted ? 'Repository scan timed out.' : 'Could not inspect the repository.' };
  } finally {
    deadline.done();
  }
}
