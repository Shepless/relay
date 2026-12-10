// The git half of a slice's merge recoveries (its one merge-conflict resolution and its rebase repairs): its build
// squashed to a single commit and replayed onto a fresh `main` (conflicts left in the worktree for the Coder), then
// checked for leftover conflicts and committed.
// Before anything moves, the branch tip and the worktree's base are kept as refs, so any failure (here, in the Coder's
// turn, in the check after it, or a crash in between) rolls the build back to exactly what it was: nothing is lost.
import { gitStatus, gitTest, revParse, runGit } from '../git/git';
import type { Worktree, Worktrees } from '../git/worktrees';

/** What a prepared resolution left for the Coder: the paths still in conflict (none when the replay applied cleanly). */
export interface Prepared {
  readonly build: Worktree;
  readonly main: string;
  readonly conflicted: readonly string[];
}

const TIP_REF = (runId: string): string => `refs/relay/pre-resolve/${runId}`;
const BASE_REF = (runId: string): string => `refs/relay/pre-resolve-base/${runId}`;
const MARKER = /leftover conflict marker/;

/** The commit `ref` names, or null when there is none. */
async function refOf(cwd: string, ref: string): Promise<string | null> {
  return (await runGit(cwd, ['for-each-ref', '--format=%(objectname)', ref])).trim() || null;
}

const unmerged = async (cwd: string): Promise<string[]> =>
  [...new Set((await runGit(cwd, ['diff', '--name-only', '-z', '--diff-filter=U'])).split('\0').filter(Boolean))];

/** Whether a resolution or rebase repair of `runId` is pending: prepared or done, and not yet confirmed by its check. */
export async function pendingResolution(worktrees: Worktrees, runId: string): Promise<boolean> {
  return (await refOf(worktrees.project.repoDir, TIP_REF(runId))) !== null;
}

/**
 * Puts the build back exactly as it was before its resolution (branch tip, files and base), when one is pending;
 * returns the build as it now is, or null when there was nothing to roll back.
 */
export async function rollbackResolution(worktrees: Worktrees, build: Worktree): Promise<Worktree | null> {
  const runId = build.runId ?? '';
  const [tip, base] = [await refOf(build.path, TIP_REF(runId)), await refOf(build.path, BASE_REF(runId))];
  if (tip === null || !build.branch) return null;
  // `reset --hard` also drops any cherry-pick in progress; ignored files (the installed dependencies) stay.
  await runGit(build.path, ['checkout', '--force', '--quiet', build.branch]);
  await runGit(build.path, ['reset', '--hard', '--quiet', tip]);
  await runGit(build.path, ['clean', '-fd', '--quiet']);
  const restored = base === null ? build : worktrees.setBase(build, base);
  await clearResolution(worktrees, runId);
  return restored;
}

/** Forgets a pending resolution: its check passed (or it was rolled back), so there is nothing to go back to. */
export async function clearResolution(worktrees: Worktrees, runId: string): Promise<void> {
  const repo = worktrees.project.repoDir;
  for (const ref of [TIP_REF(runId), BASE_REF(runId)]) if (await refOf(repo, ref)) await runGit(repo, ['update-ref', '-d', ref]);
}

/**
 * Prepares the resolution: a resolution a crash left half-done is rolled back first, then the build is replayed onto
 * `main` (`replay`), its conflicts (if any) left in the worktree.
 */
export async function prepareResolution(worktrees: Worktrees, build: Worktree, message: string, signal: AbortSignal): Promise<Prepared> {
  return replay(worktrees, (await rollbackResolution(worktrees, build)) ?? build, message, signal);
}

/**
 * Prepares a rebase repair: the build replayed onto `main` (`replay`) and, when it applies cleanly, committed there. A
 * rebase repair already pending keeps the refs it recorded, so every attempt rolls back to the build as it was before
 * the first one — unless a crash stopped the previous replay before anything was committed on the branch over its new
 * base, in which case we roll back to the saved pre-resolve tip first so nothing is lost. Conflicts (main moved again
 * since) are left in the worktree, unresolved and uncommitted.
 */
export async function prepareRebase(worktrees: Worktrees, build: Worktree, message: string, signal: AbortSignal): Promise<Prepared> {
  const crashedBeforeCommit = build.branch !== null && build.runId !== null
    && await pendingResolution(worktrees, build.runId)
    && await gitTest(build.path, ['diff', '--quiet', build.baseCommit, `refs/heads/${build.branch}`], signal);
  const from = crashedBeforeCommit ? (await rollbackResolution(worktrees, build)) ?? build : build;
  const prepared = await replay(worktrees, from, message, signal);
  if (prepared.conflicted.length === 0) await finishResolution(prepared.build, prepared.main, message, signal);
  return prepared;
}

/**
 * Replays the build onto `main`: anything uncommitted is committed, the tip and base are kept (unless a pending
 * resolution already keeps them), and the build becomes a single squashed commit cherry-picked onto `main` without
 * committing, its conflicts (if any) left in the worktree.
 */
async function replay(worktrees: Worktrees, build: Worktree, message: string, signal: AbortSignal): Promise<Prepared> {
  if (!build.branch || !build.runId) throw new Error(`Worktree ${build.id} has no branch to resolve`);
  const { path, runId } = build;
  await runGit(path, ['checkout', '--force', '--quiet', build.branch], signal);
  await worktrees.commitPending(build, message);
  const tip = await revParse(path, 'HEAD');
  if (!(await pendingResolution(worktrees, runId))) {
    await runGit(path, ['update-ref', TIP_REF(runId), tip], signal);
    await runGit(path, ['update-ref', BASE_REF(runId), build.baseCommit], signal);
  }
  const main = await worktrees.mainHead();
  const forkPoint = (await runGit(path, ['merge-base', main, tip], signal)).trim();
  await runGit(path, ['reset', '--soft', '--quiet', forkPoint], signal);
  await runGit(path, ['commit', '--quiet', '--no-verify', '--allow-empty', '-m', message], signal);
  const squashed = await revParse(path, 'HEAD');
  await runGit(path, ['reset', '--hard', '--quiet', main], signal);
  await runGit(path, ['clean', '-fd', '--quiet'], signal);
  const rebased = worktrees.setBase(build, main);
  if (await gitTest(path, ['cherry-pick', '--no-commit', squashed], signal)) return { build: rebased, main, conflicted: [] };
  return { build: rebased, main, conflicted: await unmerged(path) };
}

/**
 * Checks and commits the resolved build: no conflict marker left (`git diff --check` against the new base), every
 * path staged with none still unmerged (`git ls-files -u` empty), and something left to land over `main`. Returns the
 * resolved commit, or throws why it is not resolved.
 */
export async function finishResolution(build: Worktree, main: string, message: string, signal: AbortSignal): Promise<string> {
  const { path } = build;
  const check = await gitStatus(path, ['diff', '--check', main], signal);
  const markers = check.output.split('\n').filter((line) => MARKER.test(line));
  if (markers.length > 0) throw new Error(`Conflict markers are left: ${markers.slice(0, 10).join('; ')}`);
  await runGit(path, ['add', '-A'], signal);
  const left = (await runGit(path, ['ls-files', '-u', '-z'], signal)).split('\0').filter(Boolean);
  if (left.length > 0) throw new Error(`Paths are still unmerged: ${[...new Set(left.map((line) => line.split('\t')[1]))].join(', ')}`);
  if ((await runGit(path, ['status', '--porcelain'], signal)).trim() !== '') {
    await runGit(path, ['commit', '--quiet', '--no-verify', '-m', message], signal);
  }
  if (await gitTest(path, ['diff', '--quiet', main, 'HEAD'], signal)) throw new Error('The resolution left nothing over main to merge');
  return revParse(path, 'HEAD');
}
