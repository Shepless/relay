// The merge step's adapter: lands slices on `main` one at a time, in `pipeline_runtime.merge_queue_seq` order. The
// runner hands out queue positions and dispatches only the head; this lands it and, whatever happens, frees the
// position and wakes the next head by event. A position is in `project.db`, so a crash keeps the order; nothing polls.
import type { SqlConnection } from '@relay-v3/storage';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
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

interface MergeQueueOptions {
  readonly conn: SqlConnection;
  readonly worktrees: Worktrees;
  /** Runs the project's tests in a build worktree rebased onto a newer `main`; true when they pass. */
  retest(worktree: Worktree, signal: AbortSignal): Promise<boolean>;
}

const RELEASE = 'UPDATE pipeline_runtime SET merge_queue_seq = NULL WHERE slice_id = ?';
const HEAD_SLICE = 'SELECT slice_id AS sliceId FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL ORDER BY merge_queue_seq LIMIT 1';

const failed = (summary: string): StepResult => ({ outcome: 'failed', summary });
const ALREADY_MERGED: StepResult = { outcome: 'succeeded', summary: 'Already merged before a restart' };

export class MergeQueue extends EventEmitter<MergeQueueEvents> implements StepAdapter {
  constructor(private readonly options: MergeQueueOptions) {
    super();
  }

  /** Lands the queue head; frees its position (giving way on a conflict) and wakes the next, however it ends. */
  async run(context: StepContext): Promise<StepResult> {
    try {
      return await this.land(context);
    } finally {
      this.release(context.sliceId);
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
    if (!build?.branch) return failed(`Run ${runId} has no build worktree to merge`);
    const tip = await this.testedTip(build, build.branch, context);
    const repo = worktrees.project.repoDir;
    const main = await worktrees.mainHead();
    // Already on main: a restart after landing but before the runner settled. Landing again would be a no-op.
    if (await isAncestor(repo, tip, main)) return this.finish(context, build, main, main, false);
    // Main has not moved since the build was tested: the tested tree lands as it is, with no second test run.
    if (await isAncestor(repo, main, tip)) return this.finish(context, build, main, tip, false);
    return this.landRebased(context, build, build.branch, main);
  }

  /** Rebases the build onto `main`, tests it again and lands it if it passes; gives way on a conflict. */
  private async landRebased(context: StepContext, build: Worktree, branch: string, main: string): Promise<StepResult> {
    const { signal } = context;
    const conflict = await this.rebase(build, branch, main, signal);
    if (conflict) return failed(`Gave way in the merge queue: ${conflict}`);
    if (!(await this.options.retest(build, signal))) {
      await this.backToBranch(build, branch, signal);
      return failed('Tests failed after rebasing onto the new main');
    }
    // The rebased tree passed: drop what the test run left and move the branch onto it, so a crash from here on finds
    // the branch already tested (and, once main moves, already on main).
    await runGit(build.path, ['reset', '--hard', '--quiet'], signal);
    await runGit(build.path, ['clean', '-fdx', '--quiet'], signal);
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
      await this.options.worktrees.commitPending(build, `Relay: ${context.sliceId}`);
    } else {
      await this.backToBranch(build, branch, context.signal);
    }
    return revParse(build.path, `refs/heads/${branch}`);
  }

  /**
   * Rebases the build onto `main` on a detached HEAD, so its branch keeps the tested commits until the rebased tree
   * passes. On a conflict it puts the branch back and says why.
   */
  private async rebase(build: Worktree, branch: string, main: string, signal: AbortSignal): Promise<string | null> {
    await runGit(build.path, ['checkout', '--detach', '--quiet'], signal);
    if (await gitTest(build.path, ['rebase', '--quiet', main], signal)) return null;
    await this.backToBranch(build, branch, signal);
    return `${branch} conflicts with main at ${main.slice(0, 12)}`;
  }

  /** Puts the build back on its branch exactly: any rebase in progress dropped, untracked and ignored files removed. */
  private async backToBranch(build: Worktree, branch: string, signal: AbortSignal): Promise<void> {
    const rebaseDir = (await runGit(build.path, ['rev-parse', '--git-path', 'rebase-merge'], signal)).trim();
    if (existsSync(resolve(build.path, rebaseDir))) await runGit(build.path, ['rebase', '--quit'], signal);
    await runGit(build.path, ['checkout', '--force', '--quiet', branch], signal);
    await runGit(build.path, ['clean', '-fdx', '--quiet'], signal);
  }

  /**
   * Moves main to `tip`, marks the build merged, removes it and announces what changed. A dispatch already aborted (and
   * settled as failed by the runner) stops here, before main moves.
   */
  private async finish(context: StepContext, build: Worktree, from: string, tip: string, retested: boolean): Promise<StepResult> {
    context.signal.throwIfAborted();
    const { worktrees } = this.options;
    if (tip !== from) await this.advanceMain(from, tip);
    const paths = tip === from ? [] : await changedPaths(worktrees.project.repoDir, from, tip);
    worktrees.setState(build, 'merged');
    await worktrees.remove(build, 'merged');
    this.emit('landed', { sliceId: context.sliceId, from, to: tip, paths, retested });
    return { outcome: 'succeeded', summary: retested ? 'Rebased, tested again and merged' : 'Merged as tested' };
  }

  /**
   * Fast-forwards main from `from` to `tip`: through `merge` when the repository has main checked out (so its files
   * follow), else by moving the ref only if it is still at `from`.
   */
  private async advanceMain(from: string, tip: string): Promise<void> {
    const { repoDir, mainBranch } = this.options.worktrees.project;
    const ref = `refs/heads/${mainBranch}`;
    if ((await currentBranch(repoDir)) === ref) await runGit(repoDir, ['merge', '--ff-only', '--quiet', tip]);
    else await runGit(repoDir, ['update-ref', ref, tip, from]);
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
