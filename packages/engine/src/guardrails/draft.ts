import { DIFF_LIMITS, subsystemOwners, type SubsystemOwner } from '@relay-v3/contract';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { DEFAULT_MAX_FILES, spreadAcrossFolders } from '../architecture/scanner';
import { gitRecords, gitTest, runGitBytes } from '../git/git';
import { matchSource } from './match';

const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const git = '--no-replace-objects';
const MAX_ROWS = 15;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_SAMPLES = 256;
const metadata = /(?:^|\/)(?:\.git(?:hub|lab)(?:\/.*)?|\.git(?:ignore|attributes|modules|keep)?|\.editorconfig|readme(?:\..*)?|licen[cs]e(?:\..*)?|changelog(?:\..*)?|[^/]*\.(?:md|rst|lock))$/i;

type Draft = { hasCode: boolean; rows: SubsystemOwner[] } | { hasCode: null; rows: []; error: string };

function treeEntries(records: string[]) {
  const entries = new Map<string, { oid: string; size: number }>();
  for (const record of records) {
    const field = record.indexOf('\t');
    const path = record.slice(field + 1);
    const [mode, , oid, bytes] = record.slice(0, field).split(/ +/);
    if (mode === '120000' || mode === '160000' || metadata.test(path)) continue;
    const size = Number(bytes);
    if (!oid || !objectId.test(oid) || !Number.isSafeInteger(size) ||
        field < 0 || path.includes('\uFFFD') || path.split('/').length > 128) throw new Error('Invalid tree entry');
    if (size) entries.set(path, { oid, size });
  }

  return entries;
}

async function sample(repo: string, target: string, signal: AbortSignal) {
  if (target === 'HEAD' && !await gitTest(repo, [git, 'rev-parse', '--verify', '--quiet', 'HEAD'], signal)) {
    return { files: [], incomplete: false };
  }
  const { records } = await gitRecords(repo, [git, 'ls-tree', '-rlz', '--full-tree', target], signal, DEFAULT_MAX_FILES + 1);
  const entries = treeEntries(records);
  // Reserve framing space too. Reading by object ID never follows worktree links or edits.
  const selected = [];
  let budget = MAX_BYTES;
  for (const path of spreadAcrossFolders([...entries.keys()])) {
    const entry = entries.get(path)!;
    if (entry.size + 100 > budget) continue;
    selected.push({ path, ...entry });
    budget -= entry.size + 100;
    if (selected.length === MAX_SAMPLES) break;
  }
  const incomplete = records.length > DEFAULT_MAX_FILES || selected.length < entries.size;
  const files = selected.length ? await readSamples(repo, selected, signal) : [];
  return { files, incomplete };
}

async function readSamples(repo: string, selected: { path: string; oid: string; size: number }[], signal: AbortSignal) {
  const files = [];
  const input = selected.map(file => file.oid + '\n').join('');
  const batch = await runGitBytes(repo, [git, 'cat-file', '--batch'], signal, MAX_BYTES, input);
  let offset = 0;
  for (const { path, oid, size } of selected) {
    const header = oid + ' blob ' + size + '\n';
    const start = offset + header.length;
    if (batch.toString('ascii', offset, start) !== header || batch[start + size] !== 10) {
      throw new Error('Missing or truncated object');
    }
    offset = start + size + 1;
    const bytes = batch.subarray(start, offset - 1);
    if (!bytes.includes(0) && isUtf8(bytes)) files.push({ path, bytes });
  }
  return files;
}

// These are hints only. The guard matcher rejects declarations, comments and quoted examples.
function witnessed(path: string, text: string) {
  const hints = new Set<string>();
  const candidates = /\b(?:import|from|require)\s*\(?\s*['"]?([@\w./:-]+)|\b((?:new )?[\w$]+(?:(?:\.|::)[\w$]+){0,8})\s*\(/g;
  for (const hit of text.matchAll(candidates)) {
    if (hit[1]) hints.add('import ' + hit[1]);
    else if (!/^(?:if|for|while|switch|catch|return|require|import)$/.test(hit[2]!)) hints.add(hit[2] + '(');
    if (hints.size >= 64) break;
  }
  const { occurrences } = matchSource(path, text, [...hints].filter(hint => hint.length <= 160));
  // Prefer specific operations to a shared dependency or an unqualified helper.
  const rank = (pattern: string) => pattern.startsWith('import ') ? 1 : /[.: ]/.test(pattern) ? 0 : 2;
  return [...new Set(occurrences.map(hit => hit.pattern))].sort((a, b) => rank(a) - rank(b));
}

async function propose(files: { path: string; bytes: Buffer }[], signal: AbortSignal) {
  const rows: SubsystemOwner[] = [];
  const used = new Set<string>();
  let hasCode = false;
  for (const { path, bytes } of files) {
    await setImmediate();
    signal.throwIfAborted();
    const text = bytes.toString('utf8', 0, 16 * 1024);
    if (!text.trim() && !bytes.toString('utf8').trim()) continue;
    hasCode = true;
    const root = path.slice(0, path.lastIndexOf('/') + 1) || path;
    const area = root.replace(/\/$/, '').replaceAll('/', ' / ');
    if (rows.some(row => row.paths[0] === root)) continue;
    const id = createHash('sha256').update(root).digest('hex');
    for (const pattern of witnessed(path, text)) {
      if (used.has(pattern)) continue;
      const job = area + ' · ' + pattern.replace(/\($/, '');
      const row = { id, job, paths: [root], protectedPatterns: [pattern], pureRoots: [] };
      if (!subsystemOwners.safeParse([row]).ok) continue;
      rows.push(row);
      used.add(pattern);
      break;
    }
    if (rows.length === MAX_ROWS) break;
  }
  return { hasCode, rows };
}

/** Draft from the current commit or a pinned target. Only a complete negative scan can defer setup. */
export async function draftOwners(repo: string, target = 'HEAD', signal?: AbortSignal): Promise<Draft> {
  const deadline = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    stop.throwIfAborted();
    if (target !== 'HEAD' && !objectId.test(target)) throw new Error('Invalid target');
    const { files, incomplete } = await sample(repo, target, stop);
    const result = await propose(files, stop);
    stop.throwIfAborted();
    if (!result.hasCode && incomplete) throw new Error('Incomplete scan');
    return result;
  } catch {
    signal?.throwIfAborted();
    return { hasCode: null, rows: [], error: deadline.aborted ? 'Repository scan timed out.' : 'Could not inspect the repository.' };
  }
}
