// Bounded `git log` / `git status` reader and co-change affinity clustering for the architecture scanner.
import type { RpcOutput } from '@relay-v3/contract';
import { basename } from 'node:path';
import { gitStatus, runGit } from '../git/git';

type ArchitectureCoChangeGroup = RpcOutput<'architecture.get'>['coChangeGroups'][number];

const MAX_COMMIT_FILES_FOR_COCHANGE = 30;
const COCHANGE_MIN_COMMITS = 5;
const COCHANGE_MIN_AFFINITY = 0.75;
const COMMIT_MARKER = '__RELAY_COMMIT__';

const toPosix = (p: string): string => p.replaceAll('\\', '/');

export interface GitHistorySummary {
  readonly commitSha: string | null;
  readonly historyUnavailable: boolean;
  readonly changedFiles: number;
  readonly editCounts: ReadonlyMap<string, number>;
  readonly lastCommitMs: ReadonlyMap<string, number>;
  readonly coChangeGroups: readonly ArchitectureCoChangeGroup[];
}

function recordPairs(sortedFiles: readonly string[], pairCounts: Map<string, number>): void {
  for (let i = 0; i < sortedFiles.length; i += 1) {
    const a = sortedFiles[i];
    if (!a) continue;
    for (let j = i + 1; j < sortedFiles.length; j += 1) {
      const b = sortedFiles[j];
      if (!b) continue;
      const key = `${a}\0${b}`;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }
  }
}

function parseGitLog(stdout: string, fileSet: ReadonlySet<string>) {
  const editCounts = new Map<string, number>();
  const lastCommitMs = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  let currentFiles = new Set<string>();
  let currentTs = 0;

  const flush = (): void => {
    if (currentFiles.size === 0) return;
    const files = [...currentFiles].sort();
    for (const file of files) {
      editCounts.set(file, (editCounts.get(file) ?? 0) + 1);
      if (currentTs > (lastCommitMs.get(file) ?? 0)) lastCommitMs.set(file, currentTs);
    }
    if (files.length >= 2 && files.length <= MAX_COMMIT_FILES_FOR_COCHANGE) recordPairs(files, pairCounts);
    currentFiles = new Set();
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(COMMIT_MARKER)) {
      flush();
      currentTs = Number(line.slice(COMMIT_MARKER.length).split('|')[1] ?? 0) * 1000;
      continue;
    }
    const normalized = toPosix(line);
    if (fileSet.has(normalized)) currentFiles.add(normalized);
  }
  flush();
  return { editCounts, lastCommitMs, pairCounts };
}

interface QualifiedPair {
  readonly a: string;
  readonly b: string;
  readonly shared: number;
  readonly total: number;
  readonly affinity: number;
}

function addEdge(map: Map<string, Set<string>>, from: string, to: string): void {
  let set = map.get(from);
  if (!set) { set = new Set(); map.set(from, set); }
  set.add(to);
}

function collectComponent(start: string, adjacency: ReadonlyMap<string, ReadonlySet<string>>, visited: Set<string>): string[] {
  const queue = [start];
  visited.add(start);
  const members: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    members.push(cur);
    for (const next of adjacency.get(cur) ?? []) {
      if (!visited.has(next)) { visited.add(next); queue.push(next); }
    }
  }
  return members;
}

function summarizeCoChangeGroup(
  members: readonly string[],
  pairs: readonly QualifiedPair[],
  editCounts: ReadonlyMap<string, number>,
  lineCounts: ReadonlyMap<string, number>,
): ArchitectureCoChangeGroup {
  const memberSet = new Set(members);
  const sortedByWeight = [...members].sort((a, b) =>
    (editCounts.get(b) ?? 0) - (editCounts.get(a) ?? 0)
    || (lineCounts.get(b) ?? 0) - (lineCounts.get(a) ?? 0)
    || a.localeCompare(b),
  );
  const primaryFile = sortedByWeight[0] ?? members[0] ?? '';
  const bestPair = pairs.filter((p) => memberSet.has(p.a) && memberSet.has(p.b))
    .sort((a, b) => b.shared - a.shared || a.affinity - b.affinity)[0];
  const sharedCommits = bestPair?.shared ?? 0;
  const totalCommits = Math.max(editCounts.get(primaryFile) ?? 0, bestPair?.total ?? 0);
  const affinity = totalCommits > 0 ? sharedCommits / totalCommits : 0;
  const label = members.length === 2
    ? `${basename(sortedByWeight[0] ?? '')} + ${basename(sortedByWeight[1] ?? '')}`
    : `${basename(primaryFile)} + ${members.length - 1} linked files`;
  return {
    primaryFile,
    files: [...members].sort(),
    sharedCommits,
    totalCommits,
    affinity,
    label,
    detail: `Edited together ${sharedCommits} of ${totalCommits} times`,
  };
}

function buildCoChangeGroups(
  editCounts: ReadonlyMap<string, number>,
  pairCounts: ReadonlyMap<string, number>,
  lineCounts: ReadonlyMap<string, number>,
): ArchitectureCoChangeGroup[] {
  const qualified: QualifiedPair[] = [];
  const adjacency = new Map<string, Set<string>>();
  for (const [key, shared] of pairCounts) {
    if (shared < COCHANGE_MIN_COMMITS) continue;
    const [a, b] = key.split('\0');
    if (!a || !b) continue;
    const total = Math.max(editCounts.get(a) ?? 0, editCounts.get(b) ?? 0);
    if (total === 0) continue;
    const affinity = shared / total;
    if (affinity < COCHANGE_MIN_AFFINITY) continue;
    qualified.push({ a, b, shared, total, affinity });
    addEdge(adjacency, a, b);
    addEdge(adjacency, b, a);
  }
  const visited = new Set<string>();
  const groups: ArchitectureCoChangeGroup[] = [];
  for (const node of [...adjacency.keys()].sort()) {
    if (visited.has(node)) continue;
    const component = collectComponent(node, adjacency, visited);
    if (component.length >= 2) groups.push(summarizeCoChangeGroup(component, qualified, editCounts, lineCounts));
  }
  return groups.sort((a, b) => b.sharedCommits - a.sharedCommits || a.primaryFile.localeCompare(b.primaryFile));
}

export async function readGitHistory(
  repoDir: string,
  fileSet: ReadonlySet<string>,
  lineCounts: ReadonlyMap<string, number>,
  sinceMs: number,
  maxCommits: number,
  signal?: AbortSignal,
): Promise<GitHistorySummary> {
  const timeout = AbortSignal.timeout(10_000);
  const gitSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const head = await gitStatus(repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD'], gitSignal);
  const commitSha = head.code === 0 ? head.output.split('\n', 1)[0]?.trim() ?? null : null;
  const [log, status] = await Promise.allSettled([
    commitSha ? runGit(repoDir, [
      'log', '--no-merges', '--name-only', `--since=@${Math.floor(sinceMs / 1000)}`, `--max-count=${maxCommits}`,
      `--pretty=format:${COMMIT_MARKER}%H|%ct`,
    ], gitSignal) : '',
    runGit(repoDir, ['status', '--porcelain'], gitSignal),
  ]);
  signal?.throwIfAborted();
  const historyUnavailable = head.code > 1 || log.status === 'rejected' || status.status === 'rejected';
  const parsed = parseGitLog(log.status === 'fulfilled' ? log.value : '', fileSet);
  const changedFiles = status.status === 'fulfilled' ? status.value.split(/\r?\n/).filter((l) => l.trim().length > 0).length : 0;
  const coChangeGroups = buildCoChangeGroups(parsed.editCounts, parsed.pairCounts, lineCounts);
  return { commitSha, historyUnavailable, changedFiles, editCounts: parsed.editCounts, lastCommitMs: parsed.lastCommitMs, coChangeGroups };
}
