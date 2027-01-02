import { DIFF_LIMITS, type SubsystemOwner } from '@relay-v3/contract';
import type { OwnersStore } from '@relay-v3/storage';
import { setImmediate } from 'node:timers/promises';
import { gitRecords, gitTest, runGit, type GitProject } from '../git/git';
import { visitGuardChanges, type GuardChange as Change } from '../git/guard-input';
import { matchSide } from './pieces';
import { rulesFor } from './rules';

type Snapshot = ReturnType<OwnersStore['read']>;
type Rescan = (target: string, owners: readonly SubsystemOwner[], signal: AbortSignal) =>
  Promise<Parameters<OwnersStore['advance']>[3]>;

const git = '--no-replace-objects';
const batchSize = 16;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// A merged branch can contain temporary cleanups that never existed on the target.
// Check the first parent too: range exclusion alone doesn't prove continuity.
async function landings(repo: string, base: string, target: string, signal: AbortSignal) {
  if (!oid.test(base) || !await gitTest(repo, [git, 'rev-parse', '--verify', '--quiet', base + '^{commit}'], signal)) {
    return null;
  }
  const { records } = await gitRecords(repo, [git, 'log', '--first-parent', '--reverse', '-z',
    '--format=%H %P', base + '..' + target, '--'], signal, batchSize);
  const commits: string[] = [];
  let previous = base;
  for (const record of records) {
    const [commit, parent] = record.split(' ', 2);
    if (!commit || !oid.test(commit)) throw new Error('Invalid target history');
    if (parent !== previous) return null;
    commits.push(commit);
    previous = commit;
  }
  return commits.length ? commits : null;
}

async function applyChange(rows: Snapshot['rows'], totals: Map<string, Map<string, number>>, change: Change) {
  const { path, before, after } = change;
  const { outside } = rulesFor(path, rows);
  const patterns = [...outside.keys()];
  if (!patterns.length) return;
  const delta = new Map<string, number>();
  const add = (side: Change['after'], sign: number) => matchSide(path, side, patterns, ({ occurrences }) => {
    for (const { pattern } of occurrences) delta.set(pattern, (delta.get(pattern) ?? 0) + sign);
  });
  await add(before, -1);
  await add(after, 1);
  for (const [pattern, changeCount] of delta) {
    for (const row of outside.get(pattern)!) {
      const counts = totals.get(row.id)!;
      counts.set(pattern, counts.get(pattern)! + changeCount);
    }
  }
}

/**
 * Run outside checks, after publication or on recovery. Repeat while pending.
 * Only the configured local target proves a landing, including after PR sync.
 * Supply the approval scanner for missing history or incomplete diffs.
 */
export async function reconcileOwners(store: OwnersStore, project: Pick<GitProject, 'repoDir' | 'mainBranch'>,
  rescan: Rescan, signal: AbortSignal) {
  const snapshot = store.read();
  const { base, rows, rev } = snapshot;
  if (!base) return { snapshot, pending: false, gap: null };
  const { repoDir, mainBranch } = project;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs)]);
  const target = (await runGit(repoDir, [git, 'show-ref', '--verify', '--hash', 'refs/heads/' + mainBranch], stop)).trim();
  if (!oid.test(target)) throw new Error('Invalid owner target');
  if (base === target) return { snapshot, pending: false, gap: null };

  const recoverGap = async (from: string) => {
    signal.throwIfAborted();
    const scan = await rescan(target, rows, signal);
    signal.throwIfAborted();
    return { snapshot: store.advance(rev, from, target, scan), pending: false, gap: { from, to: target } };
  };
  const commits = await landings(repoDir, base, target, stop);
  if (!commits) return recoverGap(base);

  const totals = new Map(rows.map(row => [row.id, new Map(row.counts.map(rule => [rule.pattern, rule.current]))]));
  let current = snapshot;
  let from = base;
  for (const commit of commits) {
    // Totals are only persisted below, after the whole commit was read.
    const input = await visitGuardChanges(repoDir, from, commit, signal, async change => {
      signal.throwIfAborted();
      await applyChange(rows, totals, change);
      await setImmediate();
    });
    if (!input.complete) {
      if (input.reason === 'Git check timed out') throw new Error(input.reason);
      return recoverGap(from);
    }
    // Each step persists its own low and restart point, even if the next step fails.
    signal.throwIfAborted();
    current = store.advance(rev, from, commit, totals);
    from = commit;
  }
  return { snapshot: current, pending: from !== target, gap: null };
}
