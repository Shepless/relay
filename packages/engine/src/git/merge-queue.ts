// The merge step's adapter: lands slices on `main` one at a time, in `pipeline_runtime.merge_queue_seq` order. The
// runner hands out queue positions and dispatches only the head; this lands it and, whatever happens, frees the
// position and wakes the next head by event. A position is in `project.db`, so a crash keeps the order; nothing polls.
import type { SqlConnection } from '@relay-v3/storage';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FailureKind } from '../pipeline/policy';
import { pendingResolution } from '../pipeline/resolve-conflict';
import type { StepAdapter, StepContext, StepResult } from '../pipeline/runner';
import { changedPaths, currentBranch, gitTest, isAncestor, revParse, runGit } from './git';
import type { Worktree, Worktrees } from './worktrees';

/** A slice that reached `main`: the commits main moved between and the paths that changed, for the dirty-path watchers. */
export interface Landed {
  readonly sliceId: string;
  readonly from: string;
  readonly to: string;
  readonly paths: readonly string[];
  /** False when the tested tree landed as it was (main had not moved); true when it was rebased and tested again. */
  readonly retested: boolean;
}

interface MergeQueueEvents {
  /** The slice now at the head of the queue: advance it. */
  wake: [sliceId: string];
  landed: [landed: Landed];
}

/** How a re-test ended: when it did not pass, how (only `tests_failed` is the code's fault) and its output's tail. */
interface Retest {
  readonly passed: boolean;
  readonly summary: string;
  readonly failureKind?: FailureKind;
}

interface MergeQueueOptions {
  readonly conn: SqlConnection;
  readonly worktrees: Worktrees;
  /** Runs the project's tests in a build worktree rebased onto a newer `main`, kept as the merge dispatch's check run. */
  retest(worktree: Worktree, context: StepContext): Promise<Retest>;
}

const RELEASE = 'UPDATE pipeline_runtime SET merge_queue_seq = NULL WHERE slice_id = ?';
const HEAD_SLICE = 'SELECT slice_id AS sliceId FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL ORDER BY merge_queue_seq LIMIT 1';
const SLICE_TITLE = 'SELECT title FROM slices WHERE id = ?';

/** Commit message for a slice's work: its title as the subject line and its id in the body. */
export function sliceCommitMessage(title: string | null | undefined, sliceId: string): string {
  const subject = title?.trim().replace(/\s+/g, ' ') || `Relay: ${sliceId}`;
  return `${subject}\n\nSlice: ${sliceId}`;
}

const failed = (summary: string, failureKind?: FailureKind, files?: readonly string[]): StepResult =>
  ({ outcome: 'failed', summary, ...(failureKind ? { failureKind } : {}), ...(files ? { files } : {}) });
/** Nothing to land: no retry can make commits appear, so the merge holds at once (an empty build, not a conflict) and a retry rebuilds. */
const rebuildNeeded = (why: string): StepResult => failed(`Nothing committed to merge: rebuild needed (${why})`, 'empty_build');
const ALREADY_MERGED: StepResult = { outcome: 'succeeded', summary: 'Already merged before a restart' };

export class MergeQueue extends EventEmitter<MergeQueueEvents> implements StepAdapter {
  constructor(private readonly options: MergeQueueOptions) {
    super();
  }

  /**
   * Lands the queue head; frees its position (giving way on a conflict, at once, so the slices behind it land while it
   * is resolved) and wakes the next, however it ends, unless it was aborted (a stop frees the position itself; a
   * shutdown keeps it, so the next engine lands in the same order).
   */
  async run(context: StepContext): Promise<StepResult> {
    try {
      return await this.land(context);
    } finally {
      // A conflict frees the place here too, before the runner settles: the resolution re-enters the queue at its back.
      if (!context.signal.aborted) this.release(context.sliceId);
    }
  }

  /** After a restart: wakes the slice whose position is first, the one a crash left mid-merge if any. */
  resume(): void {
    this.wakeHead();
  }

  private async land(context: StepContext): Promise<StepResult> {
    const { worktrees } = this.options;
    const { runId } = context;
    const build = worktrees.buildFor(runId);
    // Landed before a restart: main already holds it, and only the worktree may be left to tidy away.
    if (build?.state === 'merged') await worktrees.remove(build, 'merged');
    if (build?.state === 'merged' || (!build && worktrees.mergedBuildOf(runId))) return ALREADY_MERGED;
    if (!build?.branch) return rebuildNeeded(`run ${runId} has no build worktree`);
    const tip = await this.testedTip(build, build.branch, context);
    if (tip === build.baseCommit) return rebuildNeeded(`${build.branch} has no commits over ${tip.slice(0, 12)}; an empty build is not merged`);
    const repo = worktrees.project.repoDir;
    const main = await worktrees.mainHead();
    // Already on main: a restart after landing but before the runner settled. Landing again would be a no-op.
    if (await isAncestor(repo, tip, main)) return this.finish(context, build, main, main, false);
    if (await this.landsAsTested(runId, main, tip)) return this.finish(context, build, main, tip, false);
    return this.landRebased(context, build, build.branch, main);
  }

  /**
   * Main has not moved since the build was tested, so the tested tree lands as it is, with no second test run. A merge
   * recovery still pending (rebased onto main but not yet confirmed by its check) was never tested: it is re-tested.
   */
  private async landsAsTested(runId: string, main: string, tip: string): Promise<boolean> {
    const { worktrees } = this.options;
    return (await isAncestor(worktrees.project.repoDir, main, tip)) && !(await pendingResolution(worktrees, runId));
  }

  /** Rebases the build onto `main`, tests it again and lands it if it passes; gives way on a conflict. */
  private async landRebased(context: StepContext, build: Worktree, branch: string, main: string): Promise<StepResult> {
    const { signal } = context;
    const conflict = await this.rebase(build, branch, main, signal);
    if (conflict) return failed(`Gave way in the merge queue: ${conflict.why}`, 'merge_conflict', conflict.files);
    const retest = await this.options.retest({ ...build, baseCommit: main }, context);
    if (!retest.passed) {
      await this.backToBranch(build, branch, signal);
      return failed(`Tests failed after rebasing onto the new main: ${retest.summary}`, retest.failureKind ?? 'tests_failed');
    }
    // The rebased tree passed: drop what the test run left (keeping ignored installs) and move the branch onto it, so a
    // crash from here on finds the branch already tested (and, once main moves, already on main).
    await runGit(build.path, ['reset', '--hard', '--quiet'], signal);
    await runGit(build.path, ['clean', '-fd', '--quiet'], signal);
    await runGit(build.path, ['checkout', '--quiet', '-B', branch], signal);
    return this.finish(context, build, main, await revParse(build.path, 'HEAD'), true);
  }

  /**
   * The commit the build's tests passed on: its branch tip, with anything left uncommitted committed first. A worktree
   * off its branch (a re-test the engine died in or that failed) goes back to it, dropping what that run left, since
   * the branch only ever holds tested work.
   */
  private async testedTip(build: Worktree, branch: string, context: StepContext): Promise<string> {
    if ((await currentBranch(build.path, context.signal)) === `refs/heads/${branch}`) {
      const row = this.options.conn.prepare(SLICE_TITLE).get(context.sliceId) as { title: string } | undefined;
      await this.options.worktrees.commitPending(build, sliceCommitMessage(row?.title, context.sliceId));
    } else {
      await this.backToBranch(build, branch, context.signal);
    }
    return revParse(build.path, `refs/heads/${branch}`);
  }

  /**
   * Rebases the build onto `main` on a detached HEAD, so its branch keeps the tested commits until the rebased tree
   * passes. On a conflict it notes the conflicted paths, puts the branch back and says why.
   */
  private async rebase(build: Worktree, branch: string, main: string, signal: AbortSignal): Promise<{ why: string; files: string[] } | null> {
    await runGit(build.path, ['checkout', '--detach', '--quiet'], signal);
    if (await gitTest(build.path, ['rebase', '--quiet', main], signal)) return null;
    const files = (await runGit(build.path, ['diff', '--name-only', '-z', '--diff-filter=U'], signal)).split('\0').filter(Boolean);
    await this.backToBranch(build, branch, signal);
    return { why: `${branch} conflicts with main at ${main.slice(0, 12)}`, files };
  }

  /**
   * Puts the build back on its branch exactly: any rebase in progress dropped, untracked files removed. Ignored files
   * (the installed dependencies) stay, so a retry re-tests without reinstalling.
   */
  private async backToBranch(build: Worktree, branch: string, signal: AbortSignal): Promise<void> {
    const rebaseDir = (await runGit(build.path, ['rev-parse', '--git-path', 'rebase-merge'], signal)).trim();
    if (existsSync(resolve(build.path, rebaseDir))) await runGit(build.path, ['rebase', '--quit'], signal);
    await runGit(build.path, ['checkout', '--force', '--quiet', branch], signal);
    await runGit(build.path, ['clean', '-fd', '--quiet'], signal);
  }

  /**
   * Moves main to `tip`, marks the build merged, removes it and announces what changed. A dispatch already aborted (and
   * settled as failed by the runner) stops here, before main moves.
   */
  private async finish(context: StepContext, build: Worktree, from: string, tip: string, retested: boolean): Promise<StepResult> {
    context.signal.throwIfAborted();
    const { worktrees } = this.options;
    const refused = tip === from ? null : await this.advanceMain(from, tip);
    if (refused) return failed(refused);
    const paths = tip === from ? [] : await changedPaths(worktrees.project.repoDir, from, tip);
    worktrees.setState(build, 'merged');
    await worktrees.remove(build, 'merged');
    this.emit('landed', { sliceId: context.sliceId, from, to: tip, paths, retested });
    return { outcome: 'succeeded', summary: retested ? 'Rebased, tested again and merged' : 'Merged as tested' };
  }

  /**
   * Fast-forwards main from `from` to `tip`: through `merge` when the repository has main checked out (so its files
   * follow), else by moving the ref only if it is still at `from`. Says why when main moved meanwhile or the
   * repository's checkout is in the way; null once main is at `tip`.
   */
  private async advanceMain(from: string, tip: string): Promise<string | null> {
    const { worktrees } = this.options;
    const { repoDir, mainBranch } = worktrees.project;
    const head = await worktrees.mainHead();
    if (head !== from) return `${mainBranch} moved to ${head.slice(0, 12)} while landing: the merge runs again on it`;
    const ref = `refs/heads/${mainBranch}`;
    if ((await currentBranch(repoDir)) !== ref) return (await runGit(repoDir, ['update-ref', ref, tip, from]), null);
    try {
      await runGit(repoDir, ['merge', '--ff-only', '--quiet', tip]);
      return null;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return `Could not fast-forward ${mainBranch} checked out in ${repoDir} (local changes in the way? commit or discard them, then retry): ${why}`;
    }
  }

  private release(sliceId: string): void {
    const { conn } = this.options;
    conn.transaction(() => conn.prepare(RELEASE).run(sliceId));
    this.wakeHead();
  }

  private wakeHead(): void {
    const head = this.options.conn.prepare(HEAD_SLICE).get() as { sliceId: string } | undefined;
    if (head) this.emit('wake', head.sliceId);
  }
}
