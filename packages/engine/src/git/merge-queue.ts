// The merge step's adapter: lands slices on `main` one at a time, in `pipeline_runtime.merge_queue_seq` order. The
// runner hands out queue positions and dispatches only the head; this lands it, with the slices waiting behind it in one
// check where it can (`merge-batch`), then frees the position and wakes the next head directly. A position is in
// `project.db`, so a crash keeps the order; nothing polls.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { encodeSurfaceDetails, parseSurfaceDetails, problem, selectProjectChecks, withDetails, type MergePhase } from '@relay-v3/contract';
import { readProjectChecks, writeLanded, type LandedRange, type SqlConnection } from '@relay-v3/storage';
import { checksSignOffHold, hasOpenCheck, unruledChecks } from '../pipeline/acceptance-gate';
import { readSliceDelivery, type DeliveryTarget, type PrFixTarget, type SliceDelivery } from '../pipeline/delivery-target';
import { checkGuardrails } from '../pipeline/project-check';
import type { FailureKind } from '../pipeline/policy';
import { RemoteJobError } from '../pipeline/remote-jobs';
import { clearResolution, pendingResolution } from '../pipeline/resolve-conflict';
import type { StepAdapter, StepContext, StepResult } from '../pipeline/runner';
import { backToBranch, changedPaths, currentBranch, gitTest, isAncestor, refOf, revParse, runGit, UNTESTED_REF } from './git';
import { enableAutoMerge, pushBranch, pushLeaseFor, readPullRequest, runCommand, upsertPullRequest, type RunCommand } from './github';
import { guardBatch, mergeCheckNames, policyCurrent, publishBatch, recoverCarried, stackBatch } from './merge-batch';
import { formatSliceBranch, pickAvailableBranch, resolveBranchContext } from './branch-name';
import { ensureMilestoneBranch, fastForwardBranch, followPushedTip, mergedRange, pushIfConfigured, serializePublication, syncTargetBranch } from './milestone-branch';
import type { Worktree, Worktrees } from './worktrees';

/** The branch and range are saved together, including on milestone branches. */
export interface Landed extends LandedRange {
  readonly branch: string;
}

/** How a re-test ended: when it did not pass, how (only `tests_failed` is the code's fault) and its output's tail. */
interface Retest {
  readonly passed: boolean;
  readonly summary: string;
  readonly failureKind?: FailureKind;
}

type GuardViolation = Extract<Awaited<ReturnType<typeof checkGuardrails>>, { failureKind: 'tests_failed' }>;

/** Keep the protected subject stable across line moves and bound the dispatch payload. */
function guardKeys(findings: GuardViolation['findings']): string[] {
  const keys = new Set<string>();
  for (const finding of findings) {
    const subject = 'pattern' in finding ? [finding.job, finding.pattern]
      : finding.rule === 'shim' ? [finding.path, finding.marker] : [finding.path];
    const digest = createHash('sha256').update(JSON.stringify(subject)).digest('base64url');
    keys.add(`guard:${finding.rule}:${digest}`);
    if (keys.size === 32) break;
  }
  return [...keys];
}

interface MergeQueueOptions {
  readonly conn: SqlConnection;
  readonly worktrees: Worktrees;
  /**
   * Runs the project's tests in a build worktree rebased onto a newer `main`, kept as the merge dispatch's check run.
   * `batchPaths` are what every slice stacked in it changed, when it holds more than this one.
   */
  retest(worktree: Worktree, context: StepContext, batchPaths?: readonly string[]): Promise<Retest>;
  /** Marks `call` as work on `sliceId` under way, so a stop or put-back of that slice waits for it. */
  track?<T>(sliceId: string, call: Promise<T>): Promise<T>;
  /** The one way out to `git fetch`/`push` and `gh` in `pull_request` mode; the real runner unless a test injects one. */
  readonly run?: RunCommand;
}

/** Where a slice lands: the branch it fast-forwards (null for a pull request, which lands remotely) and the commit that branch is at. */
interface Lane {
  readonly mode: DeliveryTarget['mode'];
  readonly target: string;
  readonly branch: string | null;
  readonly base: string;
  /** Where the lane's branch is checked out when it is a milestone's preview worktree. */
  readonly worktreeDir?: string;
  readonly autoMerge: boolean;
  readonly autoPush: boolean;
  readonly standsInForBranch: boolean;
  /** The milestone whose branch this lane is. */
  readonly milestoneId?: string;
  /** Set for a fix slice: `base` is the pull request's branch as origin has it, and the slice is pushed onto it. */
  readonly prFix?: PrFixTarget;
}

type Members = Parameters<typeof publishBatch>[2];

const RELEASE = 'UPDATE pipeline_runtime SET merge_queue_seq = NULL WHERE slice_id = ?';
// Snapshot the merge decision separately from the workflow switch. A retry reads the commands again.
const SET_NO_COMMANDS = `UPDATE runs SET pipeline_json = json_set(pipeline_json, '$.noProjectCommands', ?1)
  WHERE id = ?2 AND coalesce(json_extract(pipeline_json, '$.noProjectCommands'), 0) <> ?1`;
/** Only an open dispatch: one a watchdog or stop already ended keeps the phase it ended in. */
const SET_PHASE = "UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.mergePhase', ?) WHERE id = ? AND ended_at IS NULL";
/** What the merge's check ran on: the build as built, or after rebasing onto newer work (and, for a batch, which slices). */
const SET_BASIS = "UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.mergeCheck', json(?)) WHERE id = ? AND ended_at IS NULL";
const DISPATCH_OPEN = 'SELECT 1 AS open FROM step_dispatches WHERE id = ? AND ended_at IS NULL';
const SET_SOLO = "UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.soloNext', json('true')) WHERE id = ?";
/** The run's merge dispatch before this one (`step_dispatches_run_created` seeks the run). */
const PREVIOUS_MERGE = `SELECT outcome, json_extract(config_json, '$.soloNext') AS solo FROM step_dispatches
  WHERE run_id = ? AND step_name = ? AND id <> ? ORDER BY rowid DESC LIMIT 1`;
/** Marks a merge dispatch whose own rebased tree passed: unlike a batch's pass, it vouches for the branch as it now is. */
const SET_CHECKED = "UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.checked', json('true')), head_commit = ? WHERE id = ?";
/** The run's latest dispatch that either may have edited the build or checked it. */
const LAST_EDIT_OR_CHECK = `SELECT step_type AS type, outcome, json_extract(config_json, '$.checked') AS checked, head_commit AS commitId FROM step_dispatches
  WHERE run_id = ? AND (step_type IN ('agent', 'repair', 'command') OR json_extract(config_json, '$.checked') = 1)
  ORDER BY rowid DESC LIMIT 1`;
const HEAD_SLICE = 'SELECT slice_id AS sliceId FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL ORDER BY merge_queue_seq LIMIT 1';
const PUSHED = 'SELECT pr_number AS prNumber, pr_pushed_sha AS pushedSha, delivery_branch AS deliveryBranch FROM slices WHERE id = ?';
const SET_PUSHED = 'UPDATE slices SET pr_pushed_sha = ? WHERE id = ?';
const SET_PUSHED_BRANCH = 'UPDATE slices SET pr_pushed_sha = ?, delivery_branch = ? WHERE id = ?';
const SET_MILESTONE_PUSHED = 'UPDATE milestones SET pr_pushed_sha = ? WHERE id = ?';
const SET_LANDED = 'UPDATE slices SET landed_branch = ? WHERE id = ?';
const SET_LANDED_TIP = 'UPDATE slices SET landed_to = coalesce(landed_to, ?) WHERE id = ?';
const SET_DELIVERY = 'UPDATE slices SET delivery_branch = ?, pr_number = ?, pr_url = ?, pr_state = ?, landed_branch = ? WHERE id = ?';

/**
 * The target branch's commit as origin has it, fetched first: what a pull request is based on, for the merge and its
 * recoveries alike. Best effort: offline, the last fetched one; null when there is none, for the local branch to stand in.
 */
export async function fetchRemoteTarget({ project }: Worktrees, run: RunCommand): Promise<string | null> {
  await run('git', ['fetch', 'origin', project.mainBranch], project.repoDir);
  return refOf(project.repoDir, `refs/remotes/origin/${project.mainBranch}`);
}

/** In-flight `freshTargetBase` refreshes by repository folder: concurrent starts share one fetch and fast-forward. */
const refreshing = new Map<string, Promise<string | undefined>>();

/**
 * Where new work on the target branch should start: origin's newest commit when it is cleanly ahead of the local target
 * branch (which is then fast-forwarded, so the owner's checkout follows), else undefined for the local branch to stand in.
 * Best effort and never destructive: offline, no remote, unpushed local commits, divergence, a checkout with uncommitted
 * edits in the way, or any git failure all leave the local branch untouched. Concurrent calls for one repository share a
 * single refresh, since parallel fast-forwards of one ref (or one checkout's index) would race and fail.
 */
export function freshTargetBase(worktrees: Worktrees, run: RunCommand): Promise<string | undefined> {
  const { repoDir } = worktrees.project;
  const inFlight = refreshing.get(repoDir);
  if (inFlight) return inFlight;
  const refresh = refreshTarget(worktrees, run).finally(() => refreshing.delete(repoDir));
  refreshing.set(repoDir, refresh);
  return refresh;
}

async function refreshTarget(worktrees: Worktrees, run: RunCommand): Promise<string | undefined> {
  const { repoDir, mainBranch } = worktrees.project;
  try {
    const remote = await fetchRemoteTarget(worktrees, run);
    if (remote === null) return undefined;
    const local = await worktrees.mainHead();
    if (local === remote || !(await isAncestor(repoDir, local, remote))) return undefined;
    return (await fastForwardBranch(repoDir, mainBranch, local, remote)) === null ? remote : undefined;
  } catch {
    // Starting from the local branch is always safe; the merge step rebases onto origin anyway.
    return undefined;
  }
}

/**
 * A pull request's branch as origin has it, fetched now (an explicit refspec, as it is not the target branch); null when
 * the fetch fails (offline, or the branch is gone), never an older fetch's copy, which may lack what the pull request holds.
 */
export async function fetchRemoteBranch({ project }: Worktrees, run: RunCommand, branch: string): Promise<string | null> {
  const fetched = await run('git', ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], project.repoDir);
  return fetched.ok ? refOf(project.repoDir, `refs/remotes/origin/${branch}`) : null;
}

/** Commit message for a slice's work: its title as the subject line and its id in the body. */
export function sliceCommitMessage(title: string | null | undefined, sliceId: string): string {
  const subject = title?.trim().replace(/\s+/g, ' ') || `Relay: ${sliceId}`;
  return `${subject}\n\nSlice: ${sliceId}`;
}

/** Why a quick task holds in a milestone-branch project that cannot open pull requests; the cause follows. */
const NO_QUICK_PR = 'This project merges through milestone branches, so a quick task needs its own pull request. Connect GitHub (an `origin` remote and `gh auth login`), then retry.';

const failed = (summary: string, failureKind?: FailureKind, files?: readonly string[]): StepResult =>
  ({ outcome: 'failed', summary, ...(failureKind ? { failureKind } : {}), ...(files ? { files } : {}) });
/** Wraps a failed retest summary while keeping any encoded highlights and technical details intact. */
function retestFailed(retest: Retest): StepResult {
  const parsed = parseSurfaceDetails(retest.summary);
  const lead = retest.failureKind === 'did_not_run' ? 'Checks couldn’t run before merging' : 'Checks failed when re-tested before merging';
  const sentence = parsed.sentence ? `${lead}: ${parsed.sentence}` : lead;
  return failed(encodeSurfaceDetails(sentence, parsed.details ?? undefined, parsed.highlights), retest.failureKind ?? 'tests_failed');
}
const refused = (lane: Lane, why: string): { ok: false; reason: string } => ({ ok: false, reason: lane.standsInForBranch ? `${NO_QUICK_PR} ${why}` : why });
type AutoMerged = { readonly summary: string; readonly moved?: boolean } & (
  | { readonly state: 'open' }
  | { readonly state: 'merged'; readonly range: Omit<LandedRange, 'sliceId'> }
);
/** Stops a merge whose dispatch was aborted or already ended, before it reaches phase or write `next`. */
function endedBefore(signal: AbortSignal, next: string): never {
  signal.throwIfAborted();
  throw problem('merge_step_incomplete', undefined, `The merge step ended before it reached ${next}`);
}

/**
 * Asks GitHub to merge pull request `number`, and says how the step reads. One merged at once counts as merged only when
 * the local target could be brought up to it; else it stays open, for the pull request sync to settle.
 */
async function autoMergeOutcome(repo: string, run: RunCommand, number: number, target: string, tip: string): Promise<AutoMerged> {
  const auto = await enableAutoMerge(repo, run, number);
  const opened = `Opened pull request #${number}`;
  if (!auto.ok) return { state: 'open', summary: `${opened} (auto-merge not enabled: ${auto.reason})` };
  if (auto.value.kind === 'unavailable') return { state: 'open', summary: `${opened} (auto-merge not enabled: ${auto.value.reason})` };
  if (auto.value.kind !== 'merged') return { state: 'open', summary: `${opened}, merging when its checks pass` };
  const summary = `Merged pull request #${number}`;
  const { moved, stuck } = await syncTargetBranch(repo, run, target);
  if (stuck) return { state: 'open', summary: `${summary}, but local ${target} does not hold it yet. ${stuck}` };
  const pull = await readPullRequest(repo, run, number);
  const range = pull.ok && pull.value.state === 'merged' && pull.value.base === target && pull.value.headCommit === tip
    ? await mergedRange(repo, target, pull.value.mergeCommit) : undefined;
  return range
    ? { state: 'merged', summary, moved: !!moved, range }
    : { state: 'open', summary: `${summary}, awaiting verification on ${target}`, moved: !!moved };
}

const landedSummary = (retested: boolean, unchecked: boolean): string =>
  unchecked ? 'Merged without checks' : retested ? 'Tested again and merged' : 'Merged as tested';

/** A pull request delivered with no project check: merged says so; open keeps its own state and notes the skipped check. */
/** What a delivered pull request says, owning up to a skipped check when checks are off. */
const pullRequestSummary = ({ state, number, summary }: { state: AutoMerged['state']; number: number; summary: string }, unchecked: boolean): string => {
  if (!unchecked) return summary;
  return state === 'merged' ? `Merged without checks in pull request #${number}` : `${summary}; the project check was skipped`;
};

/** Nothing to land: no retry can make commits appear, so the merge holds at once (an empty build, not a conflict) and a retry rebuilds. */
const rebuildNeeded = (why: string): StepResult => failed(`Nothing committed to merge: rebuild needed (${why})`, 'empty_build');
const ALREADY_MERGED: StepResult = { outcome: 'succeeded', summary: 'Already merged before a restart' };

export class MergeQueue implements StepAdapter {
  /**
   * The runs of a batch that failed its check, each with the whole batch: they are checked one at a time until the one at
   * fault fails. Lost on a restart, which only costs one more batch check; the head's own mark is on its dispatch.
   */
  private readonly alone = new Map<string, readonly string[]>();
  /** What a slice landed by another's batch says when its own turn comes. */
  private readonly batched = new Map<string, string>();

  private schedule?: (sliceId: string) => void;

  constructor(private readonly options: MergeQueueOptions) {}

  setScheduler(schedule: (sliceId: string) => void): void {
    this.schedule = schedule;
  }

  /**
   * Lands the queue head; frees its position (giving way on a conflict, at once, so the slices behind it land while it
   * is resolved) and wakes the next, however it ends, unless it is to run again (`requeue`, or its re-test lost its
   * worker) or was aborted (a stop frees the position itself; a shutdown keeps it, so the next engine lands in the same
   * order).
   */
  async run(context: StepContext): Promise<StepResult> {
    let runsAgain = false;
    try {
      const result = await this.land(context);
      runsAgain = result.outcome === 'requeue';
      this.forget(context.runId, result);
      return result;
    } catch (error) {
      runsAgain = error instanceof RemoteJobError && error.lost;
      throw error;
    } finally {
      // A conflict frees the place here too, before the runner settles: the resolution re-enters the queue at its back.
      if (!context.signal.aborted && !runsAgain) this.release(context.sliceId);
    }
  }

  /** A slice that landed is no longer to be checked alone; one whose own tests failed was the fault, so its whole batch is free to batch again. */
  private forget(runId: string, { outcome, failureKind }: StepResult): void {
    if (outcome === 'succeeded') this.alone.delete(runId);
    else if (failureKind === 'tests_failed') for (const each of this.alone.get(runId) ?? []) this.alone.delete(each);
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
    if (build?.state === 'merged' || (!build && worktrees.mergedBuildOf(runId))) return this.landedEarlier(context);
    if (!build?.branch) return rebuildNeeded(`run ${runId} has no build worktree`);
    return this.landBuild(context, build, build.branch);
  }

  private checksOff(context: StepContext): boolean {
    if (context.step.checkBeforeMerge === false) return true;
    const { conn } = this.options;
    return conn.transaction(() => {
      const empty = selectProjectChecks(readProjectChecks(conn), context.step.checkNames).length === 0;
      if (conn.prepare(SET_NO_COMMANDS).run(Number(empty), context.runId).changes) {
        conn.changed('runs', context.runId);
        conn.changed('slices', context.sliceId);
      }
      return empty;
    });
  }

  private async landBuild(context: StepContext, build: Worktree, branch: string): Promise<StepResult> {
    const { worktrees } = this.options;
    const unchecked = this.checksOff(context);
    const tip = await this.testedTip(build, branch, context);
    if (tip === build.baseCommit) return rebuildNeeded(`${branch} has no commits over ${tip.slice(0, 12)}; an empty build is not merged`);
    const repo = worktrees.project.repoDir;
    const closed = await this.prFixClosed(context);
    if (closed) return closed;
    const lane = await this.laneOf(context.sliceId);
    const main = lane.base;
    if (lane.branch !== null && (await this.recover(context, build, lane, lane.branch))) return this.landedEarlier(context, lane);
    // Already on the lane: a restart after landing but before the runner settled. Landing again would be a no-op.
    if (await isAncestor(repo, tip, main)) return this.finish(context, build, lane, main, false, unchecked);
    const ready = unchecked ? await isAncestor(repo, main, tip) : await this.landsAsTested(context.runId, main, tip);
    if (ready) return this.guardAndLand(context, build, branch, lane, tip, unchecked);
    return (unchecked ? null : await this.landBatch(context, build, branch, lane)) ?? this.landRebased(context, build, branch, lane, tip, unchecked);
  }

  /**
   * Settles a slice that is already on its lane: landed by a batch, which pushed it, or before a restart, which may have come
   * before the push. The branch is then pushed again, which changes nothing when `origin` already has it.
   */
  private async landedEarlier(context: StepContext, lane?: Lane): Promise<StepResult> {
    const { sliceId, runId } = context;
    const summary = this.batched.get(runId);
    this.batched.delete(runId);
    if (summary) return { outcome: 'succeeded', summary };
    // A pull request lands remotely: there is nothing to push, nor a target to fetch for it.
    if (this.landsRemotely(sliceId)) return ALREADY_MERGED;
    return { ...ALREADY_MERGED, summary: `${ALREADY_MERGED.summary}${await this.autoPush(lane ?? (await this.laneOf(sliceId)), context)}` };
  }

  /** Settles a slice whose batch moved the branch before the engine could record it; false when there is none to settle. */
  private async recover(context: StepContext, build: Worktree, lane: Lane, branch: string): Promise<boolean> {
    const { sliceId, runId } = context;
    const landed = await recoverCarried(this.options, { ...lane, branch }, { sliceId, runId });
    if (!landed) return false;
    await this.options.worktrees.remove(build, 'merged');
    return true;
  }

  /**
   * Whether this slice must be checked by itself: it was in a batch that failed, or (kept across a restart) its last merge
   * dispatch headed one or was such a solo check cut short. The mark is carried onto this dispatch for the same reason.
   */
  private checksAlone({ runId, dispatchId, step }: StepContext): boolean {
    const { conn } = this.options;
    if (!this.owesSoloCheck(runId, step.step_name, dispatchId)) return false;
    conn.transaction(() => conn.prepare(SET_SOLO).run(dispatchId));
    return true;
  }

  private owesSoloCheck(runId: string, stepName: string, dispatchId: string): boolean {
    const previous = this.options.conn.prepare(PREVIOUS_MERGE).get(runId, stepName, dispatchId) as { outcome: string | null; solo: number | null } | undefined;
    return this.alone.has(runId) || (previous?.outcome === 'interrupted' && previous.solo === 1);
  }

  /**
   * Asked before the head's merge is dispatched: whether it is about to pay for a check a neighbour could share. That is
   * a tested build on a local branch that has moved (or was never tested as it stands), not owed a check of its own.
   */
  async awaitsSharedCheck(sliceId: string, runId: string, stepName: string): Promise<boolean> {
    const { worktrees } = this.options;
    if (this.owesSoloCheck(runId, stepName, '') || this.runsAlone(sliceId, runId, stepName)) return false;
    const build = worktrees.buildFor(runId);
    if (build?.state !== 'ready' || !build.branch) return false;
    const repo = worktrees.project.repoDir;
    const to = this.deliveryOf(sliceId).target;
    if (this.landsRemotely(sliceId)) return false;
    // A milestone branch not made yet is left alone: the merge makes it.
    const base = to.mode === 'milestone_branch' ? await refOf(repo, `refs/heads/${String(to.milestone.branchName)}`) : await worktrees.mainHead();
    const tip = await refOf(repo, `refs/heads/${build.branch}`);
    if (base === null || tip === null || tip === build.baseCommit || (await isAncestor(repo, tip, base))) return false;
    return !(await this.landsAsTested(runId, base, tip));
  }

  /** Whether the slice lands on a pull request, a fix's or its own: remotely, so no local branch moves for it. */
  private landsRemotely(sliceId: string): boolean {
    const { target, prFix } = this.deliveryOf(sliceId);
    return target.mode === 'pull_request' || prFix !== null;
  }

  /** Whether no check is shared: the merge has none to run, or the slice owes a sign-off and is checked solo. */
  private runsAlone(sliceId: string, runId: string, stepName: string): boolean {
    const { conn } = this.options;
    return selectProjectChecks(readProjectChecks(conn), mergeCheckNames(conn, runId, stepName)).length === 0 || hasOpenCheck(conn, sliceId);
  }

  /**
   * Tests the slices waiting behind this one stacked onto it, and lands them all with it in one move of the branch. Null
   * when this slice is to be checked alone or there is nothing to stack.
   */
  private async landBatch(context: StepContext, build: Worktree, branch: string, lane: Lane): Promise<StepResult | null> {
    const { sliceId, runId, signal } = context;
    if (this.checksAlone(context) || lane.branch === null || hasOpenCheck(this.options.conn, sliceId)) return null;
    const onto = { ...lane, branch: lane.branch };
    const replaying = (): void => this.record(context, 'rebasing');
    const batch = await stackBatch(this.options, onto, { sliceId, runId }, signal, (each) => this.alone.has(each), replaying);
    if (!batch) return null;
    try {
      this.record(context, 'batch_checking', { basis: 'rebased', slices: batch.members.map((member) => member.sliceId) });
      const guard = await guardBatch(this.options.conn, batch, signal);
      signal.throwIfAborted();
      if (!guard.passed) return this.split(context, batch.members);
      const retest = await this.options.retest({ ...build, baseCommit: lane.base }, context, batch.paths);
      signal.throwIfAborted();
      if (!retest.passed) {
        // A shared command that could not run would fare no better on individual slices.
        if (retest.failureKind && retest.failureKind !== 'tests_failed') {
          return retestFailed(retest);
        }
        return this.split(context, batch.members);
      }
      return await this.publish(context, build, onto, guard.members);
    } finally {
      await this.restoreDetached(build, branch);
    }
  }

  /** Even an incomplete guardrail inspection can be caused by one member's files. */
  private split({ dispatchId }: StepContext, members: readonly { runId: string }[]): StepResult {
    const cohort = members.map((member) => member.runId);
    for (const each of cohort) this.alone.set(each, cohort);
    this.options.conn.transaction(() => this.options.conn.prepare(SET_SOLO).run(dispatchId));
    return { outcome: 'requeue', summary: `Batch check did not pass. Checking each of the ${members.length} slices separately` };
  }

  /** Lands a batch whose check passed, fencing every slice in it against a stop or put-back while the branch moves. */
  private async publish(context: StepContext, build: Worktree, lane: Lane & { branch: string }, members: Members): Promise<StepResult> {
    const { sliceId, signal } = context;
    signal.throwIfAborted();
    this.record(context, 'landing');
    const publishing = serializePublication(this.options.conn, async () => {
      this.assertOpen(context, 'publication');
      if (!isDeepStrictEqual(await this.laneOf(sliceId, lane), lane)) {
        return { ok: false, stale: true, reason: 'The batch destination changed' } as const;
      }
      return publishBatch(this.options, lane, members, signal);
    }, signal);
    // The head is already tracked by its own dispatch. Registered before anything is awaited, so no stop slips between.
    for (const member of members.slice(1)) void this.options.track?.(member.sliceId, publishing);
    const published = await publishing;
    if (!published.ok) {
      return published.stale ? { outcome: 'requeue', summary: `${published.reason}: the merge queue is checked again` } : failed(published.reason);
    }
    const title = this.deliveryOf(sliceId).title.trim() || sliceId;
    for (const member of members.slice(1)) {
      this.alone.delete(member.runId);
      this.batched.set(member.runId, `Merged in batch with ${title} (${member.from.slice(0, 12)}..${member.to.slice(0, 12)})`);
    }
    await this.options.worktrees.remove(build, 'merged');
    // Once for the whole batch: the branch moved once.
    const warning = await this.autoPush(lane, context);
    for (const member of members.slice(1)) this.batched.set(member.runId, `${this.batched.get(member.runId) ?? ''}${warning}`);
    return { outcome: 'succeeded', summary: `Tested ${members.length} slices together and merged${warning}` };
  }

  /**
   * Where this slice lands (`delivery-target`): the target branch (`direct`), the milestone's branch, made with its
   * preview worktree on first use (`milestone_branch`), or the target branch as GitHub has it (`pull_request`).
   */
  private async laneOf(sliceId: string, previous?: Lane): Promise<Lane> {
    const { conn, worktrees } = this.options;
    const delivery = this.deliveryOf(sliceId);
    const to = delivery.target;
    const target = worktrees.project.mainBranch;
    if (delivery.prFix) {
      // A rewind still permits a fast-forward push, so refresh the destination even during final validation.
      const base = await fetchRemoteBranch(worktrees, this.options.run ?? runCommand, delivery.prFix.branch);
      if (base === null) throw problem('pr_fix_branch_missing', { branch: delivery.prFix.branch });
      return { mode: 'pull_request', target, branch: null, base, prFix: delivery.prFix, autoMerge: false, autoPush: false, standsInForBranch: false };
    }
    const lane = { mode: to.mode, target, autoMerge: delivery.autoMerge, autoPush: delivery.autoPush, standsInForBranch: delivery.standsInForBranch };
    if (to.mode === 'direct') return { ...lane, branch: target, base: await worktrees.mainHead() };
    if (to.mode === 'milestone_branch') {
      if (previous?.milestoneId === to.milestone.id && previous.branch === to.milestone.branchName) {
        return { ...previous, ...lane, base: await revParse(worktrees.project.repoDir, `refs/heads/${previous.branch}`) };
      }
      const { branch, worktree } = await ensureMilestoneBranch(conn, worktrees, to.milestone);
      return { ...lane, branch, milestoneId: to.milestone.id, worktreeDir: worktree.path, base: await revParse(worktrees.project.repoDir, `refs/heads/${branch}`) };
    }
    const remote = await fetchRemoteTarget(worktrees, this.options.run ?? runCommand);
    return { ...lane, branch: null, base: remote ?? (await worktrees.mainHead()) };
  }

  private deliveryOf(sliceId: string): SliceDelivery {
    const delivery = readSliceDelivery(this.options.conn, sliceId);
    if (!delivery) throw problem('slice_gone', undefined, `No slice ${sliceId} to merge`);
    return delivery;
  }

  /**
   * Main has not moved since the build was tested, so the tested tree lands as it is, with no second test run. A build no
   * check has passed since its last edit (a workflow with no check step), a merge recovery still pending (rebased onto
   * main but not yet confirmed by its check), or edits committed after the checks passed, were never tested: they are
   * re-tested.
   */
  private async landsAsTested(runId: string, main: string, tip: string): Promise<boolean> {
    const { worktrees } = this.options;
    const repo = worktrees.project.repoDir;
    return this.passedCheckAt(runId, tip) && (await isAncestor(repo, main, tip)) && !(await pendingResolution(worktrees, runId))
      && (await refOf(repo, UNTESTED_REF(runId))) === null;
  }

  /**
   * Whether the project's check passed on exactly `tip` since the run's last edit (asked only when the project has a check).
   * A tip other than the commit the check recorded (a manual commit on the slice branch) or no recorded commit was never tested.
   */
  private passedCheckAt(runId: string, tip: string): boolean {
    const { conn } = this.options;
    const last = conn.prepare(LAST_EDIT_OR_CHECK).get(runId) as
      { type: string; outcome: string | null; checked: number | null; commitId: string | null } | undefined;
    const passed = last?.checked === 1 || (last?.type === 'command' && last.outcome === 'succeeded');
    return passed && last?.commitId === tip;
  }

  /**
   * Writes the live phase of a merge dispatch (and, with `check`, what its check runs on) so views follow it without
   * polling. A dispatch already ended (a watchdog's timeout, a stop) is left as it ended and the merge goes no further.
   */
  private record({ dispatchId, signal }: StepContext, phase: MergePhase | null, check?: { basis: 'as_built' | 'rebased'; slices?: string[]; guardKeys?: string[] }): void {
    const { conn } = this.options;
    const open = conn.transaction(() => {
      if (Number(conn.prepare(SET_PHASE).run(phase, dispatchId).changes) === 0) return false;
      if (check) conn.prepare(SET_BASIS).run(JSON.stringify(check), dispatchId);
      conn.changed('step_dispatches', dispatchId);
      return true;
    });
    if (!open) endedBefore(signal, phase ?? 'guardrail result');
  }

  /** Stops the merge before its next outside write once its dispatch has ended or been aborted (a watchdog's timeout, a stop). */
  private assertOpen({ dispatchId, signal }: StepContext, next: string): void {
    if (signal.aborted || !this.options.conn.prepare(DISPATCH_OPEN).get(dispatchId)) endedBefore(signal, next);
  }

  /** Keep the original branch until the detached candidate passes. Cleanup must survive cancellation. */
  private async landRebased(context: StepContext, build: Worktree, branch: string, lane: Lane, tip: string, unchecked: boolean): Promise<StepResult> {
    const { signal } = context;
    const behind = !(await isAncestor(build.path, lane.base, tip));
    signal.throwIfAborted();
    try {
      if (behind) {
        this.record(context, 'rebasing');
        const conflict = await this.rebase(build, branch, lane, signal);
        if (conflict) return failed(`Gave way in the merge queue: ${conflict.why}`, 'merge_conflict', conflict.files);
      } else {
        await runGit(build.path, ['checkout', '--detach', '--quiet', tip], signal);
      }
      return await this.guardAndLand(context, build, branch, lane, tip, unchecked, { behind });
    } finally {
      await this.restoreDetached(build, branch);
    }
  }

  private async restoreDetached(build: Worktree, branch: string): Promise<void> {
    if (build.runId && this.options.worktrees.buildFor(build.runId) && await currentBranch(build.path) !== `refs/heads/${branch}`) {
      await backToBranch(build.path, branch);
    }
  }

  /** Only the optional project commands can reuse a previous pass. Every solo publication needs a fresh guard. */
  private async guardAndLand(context: StepContext, build: Worktree, branch: string, lane: Lane, original: string,
    unchecked: boolean, detached?: { behind: boolean }): Promise<StepResult> {
    const { conn, worktrees } = this.options;
    const { signal, runId } = context;
    const basis = detached?.behind || await pendingResolution(worktrees, runId) ? 'rebased' : 'as_built';
    const to = detached ? await revParse(build.path, 'HEAD') : original;
    const guard = await checkGuardrails(conn, build.path, { from: lane.base, to, materialized: true, signal });
    if (!guard.passed) {
      if (guard.failureKind === 'did_not_run') {
        this.record(context, null, { basis });
        return failed(guard.summary, guard.failureKind);
      }
      this.record(context, null, { basis, guardKeys: guardKeys(guard.findings) });
      return { ...failed(guard.summary, guard.failureKind), findings: [...new Set(guard.findings.map(finding => finding.rule))] };
    }
    const retested = !!detached && !unchecked;
    if (retested) {
      this.record(context, basis === 'rebased' ? 'rechecking' : 'checking', { basis });
      const retest = await this.options.retest({ ...build, baseCommit: lane.base }, context);
      if (!retest.passed) return retestFailed(retest);
    } else {
      this.record(context, null, { basis });
    }

    return serializePublication(conn, async () => {
      this.assertOpen(context, 'publication');
      const current = await this.laneOf(context.sliceId, lane);
      const ref = `refs/heads/${branch}`;
      if (!isDeepStrictEqual(current, lane) || await refOf(build.path, ref) !== original ||
          await revParse(build.path, 'HEAD') !== guard.basis.to ||
          !policyCurrent(conn, guard.basis)) {
        return { outcome: 'requeue', summary: 'The build, destination or guardrails changed. Checking again.' };
      }
      this.assertOpen(context, 'landing');
      if (detached) {
        await runGit(build.path, ['update-ref', ref, to, original], signal);
        await backToBranch(build.path, branch);
        worktrees.events.emit({ type: 'branch.moved', branch });
        await runGit(build.path, ['update-ref', '-d', UNTESTED_REF(runId)], signal);
        if (retested) {
          conn.transaction(() => conn.prepare(SET_CHECKED).run(to, context.dispatchId));
          await clearResolution(worktrees, runId);
        }
      }
      this.assertOpen(context, 'sign-off');
      return this.signedOff(context, to) ?? this.finish(context, build, current, to, retested, unchecked);
    }, signal);
  }

  /**
   * The owner's sign-off on acceptance checks no test proves, asked once the check has passed and before anything lands:
   * null when none is open. Otherwise nothing lands and the merge holds for the owner, with the tested commit kept on
   * this dispatch (`$.checked`, `head_commit`) so approving lands exactly that build with no second check run.
   */
  private signedOff({ sliceId }: StepContext, tested: string): StepResult | null {
    const unruled = unruledChecks(this.options.conn, sliceId);
    if (unruled === null) return null;
    return { ...failed('Waiting for the owner to confirm the remaining checks before merging'), hold: checksSignOffHold(unruled), headCommit: tested };
  }

  /**
   * The build's branch tip, with anything left uncommitted committed first and marked untested (`UNTESTED_REF`), since it
   * was written after the checks passed. A worktree off its branch (a re-test the engine died in or that failed) goes
   * back to it, dropping what that run left.
   */
  private async testedTip(build: Worktree, branch: string, context: StepContext): Promise<string> {
    if ((await currentBranch(build.path, context.signal)) === `refs/heads/${branch}`) {
      // Marked before committing, so a crash in between cannot leave an unmarked, untested commit.
      if ((await runGit(build.path, ['status', '--porcelain'], context.signal)).trim() !== '') {
        await runGit(build.path, ['update-ref', UNTESTED_REF(context.runId), 'HEAD'], context.signal);
      }
      await this.options.worktrees.commitPending(build, sliceCommitMessage(this.deliveryOf(context.sliceId).title, context.sliceId));
    } else {
      await backToBranch(build.path, branch, context.signal);
    }
    return revParse(build.path, `refs/heads/${branch}`);
  }

  /**
   * Rebases the build onto its lane's base on a detached HEAD, so its branch keeps the tested commits until the rebased tree
   * passes. On a conflict it notes the conflicted paths, puts the branch back and says why.
   */
  private async rebase(build: Worktree, branch: string, { base, branch: lands, target, prFix }: Lane, signal: AbortSignal): Promise<{ why: string; files: string[] } | null> {
    await runGit(build.path, ['checkout', '--detach', '--quiet'], signal);
    // A fix that is itself a merge (a conflict resolution) is brought up to date by merging, so its conflicts are not replayed.
    const merging = prFix !== undefined && (await runGit(build.path, ['rev-list', '--merges', '--count', `${base}..HEAD`], signal)).trim() !== '0';
    if (await gitTest(build.path, merging ? ['merge', '--no-edit', '--quiet', base] : ['rebase', '--quiet', base], signal)) return null;
    const files = (await runGit(build.path, ['diff', '--name-only', '-z', '--diff-filter=U'], signal)).split('\0').filter(Boolean);
    if (merging) await runGit(build.path, ['merge', '--abort'], signal);
    return { why: withDetails(`${branch} conflicts with ${lands ?? target}`, `Target commit: ${base.slice(0, 12)}`), files };
  }

  /**
   * Lands the build's `tip` where its lane says, records the landing and removes the merged build.
   * A dispatch already aborted (and settled as failed by the runner) stops here, before anything moves.
   */
  private finish(context: StepContext, build: Worktree, lane: Lane, tip: string, retested: boolean, unchecked = false): Promise<StepResult> {
    return lane.prFix ? this.finishPrFix(context, build, lane, lane.prFix, tip) : this.finishLanded(context, build, lane, tip, retested, unchecked);
  }

  private async finishLanded(context: StepContext, build: Worktree, lane: Lane, tip: string, retested: boolean, unchecked: boolean): Promise<StepResult> {
    context.signal.throwIfAborted();
    const { worktrees } = this.options;
    const from = lane.base;
    let summary = landedSummary(retested, unchecked);
    // Commits the lane already holds need no pull request: the slice is landed on the target as it stands.
    if (lane.mode === 'pull_request' && tip !== from) {
      const delivered = await this.deliverPullRequest(context, build, lane, tip);
      if (!delivered.ok) return failed(delivered.reason);
      summary = pullRequestSummary(delivered, unchecked);
    } else {
      const paths = tip === from ? [] : await changedPaths(worktrees.project.repoDir, from, tip);
      const moving = tip === from ? null : lane.branch;
      if (moving) {
        context.signal.throwIfAborted();
        this.record(context, 'landing');
        const refused = await fastForwardBranch(worktrees.project.repoDir, moving, from, tip, lane.worktreeDir);
        if (refused) return failed(refused);
      }
      this.recordLanding({ branch: lane.branch ?? lane.target, sliceId: context.sliceId, from, to: tip, paths });
      if (moving) worktrees.events.emit({ type: 'branch.moved', branch: moving });
      summary += await this.autoPush(lane, context);
    }
    worktrees.setState(build, 'merged');
    await worktrees.remove(build, 'merged');
    return { outcome: 'succeeded', summary };
  }

  /** Holds the merge for the owner when the pull request a fix belongs to is no longer open; null when it is open (or the slice is no fix). */
  private async prFixClosed(context: StepContext): Promise<StepResult | null> {
    const pr = this.deliveryOf(context.sliceId).prFix;
    if (!pr) return null;
    const read = await readPullRequest(this.options.worktrees.project.repoDir, this.options.run ?? runCommand, pr.number);
    if (!read.ok) return failed(`Could not read pull request #${pr.number}: ${read.reason}`);
    if (read.value.state === 'open') return null;
    const reason = `Pull request #${pr.number} is already merged or closed.`;
    return { ...failed(reason), hold: { code: 'owner_requested', reason } };
  }

  /**
   * Pushes a fix's tested `tip` onto its open pull request's branch, never forcing: a branch that moved meanwhile sends the
   * merge round again (it is brought up to date and checked), so nobody else's commits are overwritten. The slice's pull request
   * is recorded only once the push is in, so the sync settles the fix with the pull request.
   */
  private async finishPrFix(context: StepContext, build: Worktree, lane: Lane, pr: PrFixTarget, tip: string): Promise<StepResult> {
    const { conn, worktrees } = this.options;
    const closed = await this.prFixClosed(context);
    if (closed) return closed;
    const repo = worktrees.project.repoDir;
    const run = this.options.run ?? runCommand;
    // Already on the pull request's branch: a restart after the push.
    if (!(await isAncestor(repo, tip, lane.base))) {
      this.assertOpen(context, 'pushing');
      this.record(context, 'pushing');
      const pushed = await run('git', ['push', '--porcelain', 'origin', `${tip}:refs/heads/${pr.branch}`], repo);
      if (!pushed.ok) {
        const now = await fetchRemoteBranch(worktrees, run, pr.branch);
        if (now !== null && now !== lane.base) return { outcome: 'requeue', summary: `${pr.branch} moved while the fix was pushed: it is brought up to date and checked again` };
        return failed(`Could not push to ${pr.branch}: ${pushed.reason}`);
      }
    }
    const behind = pr.milestoneId === null ? null : await this.followMilestonePush(pr.branch, tip);
    conn.transaction(() => {
      conn.prepare(SET_PUSHED).run(tip, context.sliceId);
      // Recorded only while the local milestone branch holds the fix: the milestone's next push leases on it, and a stale
      // local branch leased on the fix's tip would overwrite the fix (and anyone's commits merged into it).
      if (pr.milestoneId !== null && behind === null) {
        conn.prepare(SET_MILESTONE_PUSHED).run(tip, pr.milestoneId);
        conn.changed('milestones', pr.milestoneId);
      }
      conn.prepare(SET_DELIVERY).run(pr.branch, pr.number, pr.url, 'open', null, context.sliceId);
      conn.changed('slices', context.sliceId);
    });
    worktrees.setState(build, 'merged');
    await worktrees.remove(build, 'merged');
    const summary = `Pushed the fix onto pull request #${pr.number}`;
    return { outcome: 'succeeded', summary: behind === null ? summary : `${summary}. Warning: ${behind}` };
  }

  /** Moves the local milestone branch (and its preview worktree) up to a fix pushed onto its pull request; why it could not, or null. */
  private async followMilestonePush(branch: string, tip: string): Promise<string | null> {
    const { worktrees } = this.options;
    const before = await refOf(worktrees.project.repoDir, `refs/heads/${branch}`);
    const behind = await followPushedTip(worktrees.project.repoDir, branch, tip);
    if (behind === null && before !== null && before !== tip) worktrees.events.emit({ type: 'branch.moved', branch });
    return behind;
  }

  /**
   * Pushes the branch a slice landed on when the project does so by itself; answers the warning to add to the summary.
   * What a milestone's branch now holds on `origin` is recorded, as its combined pull request pushes over exactly that.
   */
  private async autoPush(lane: Lane, context: StepContext): Promise<string> {
    if (!lane.autoPush || lane.branch === null || lane.mode === 'pull_request') return '';
    this.record(context, 'pushing');
    const { conn, worktrees } = this.options;
    const { pushed, warning } = await pushIfConfigured(worktrees.project.repoDir, lane.branch, this.options.run ?? runCommand);
    if (pushed !== null && lane.milestoneId !== undefined) conn.transaction(() => conn.prepare(SET_MILESTONE_PUSHED).run(pushed, lane.milestoneId!));
    return warning;
  }

  private recordLanding(range: Landed): void {
    const { conn } = this.options;
    conn.transaction(() => {
      conn.prepare(SET_LANDED).run(range.branch, range.sliceId);
      // A restart may find the commit already present. Keep the original range if it was recorded.
      if (range.from === range.to) conn.prepare(SET_LANDED_TIP).run(range.to, range.sliceId);
      else writeLanded(conn, Date.now(), range);
      conn.changed('slices', range.sliceId);
    });
  }

  /**
   * Pushes the slice's commits on its human-friendly branch (saved as `delivery_branch`), opens (or updates) its pull request on the target branch and, when
   * the project merges by itself, asks GitHub to merge it. A repository that refuses auto-merge leaves the pull request
   * open for the owner; a failed push or pull request fails the step, which a retry repeats safely. One merged at once has
   * its commits fetched and the local target branch fast-forwarded to them, and says what the target moved by; while the
   * local target cannot be brought up to them it is recorded as open, for the pull request sync to settle.
   */
  private async deliverPullRequest(
    context: StepContext, build: Worktree, lane: Lane, tip: string,
  ): Promise<{ ok: true; state: AutoMerged['state']; number: number; summary: string } | { ok: false; reason: string }> {
    const { conn, worktrees } = this.options;
    // A GitHub response can arrive after timeout and trigger another write within the same helper.
    const run: RunCommand = (...command) => {
      this.assertOpen(context, 'pull request delivery');
      return (this.options.run ?? runCommand)(...command);
    };
    const repo = worktrees.project.repoDir;
    const { title, intent } = this.deliveryOf(context.sliceId);
    const body = [intent, `Slice: ${context.sliceId}`, 'Opened by Relay.'].filter(Boolean).join('\n\n');
    const last = conn.prepare(PUSHED).get(context.sliceId) as { prNumber: number | null; pushedSha: string | null; deliveryBranch: string | null };
    // A branch saved by an earlier push (or an older Relay) is reused verbatim so a retry updates the same pull request.
    // Otherwise the build's own branch already carries the slice's human-friendly name (picking again would only see it
    // taken and add `-2`); a build from an older Relay (`relay/...`) gets a fresh name.
    const branch = last.deliveryBranch ?? (build.branch !== null && !build.branch.startsWith('relay/')
      ? build.branch
      : await pickAvailableBranch(repo, formatSliceBranch(resolveBranchContext(conn, { sliceId: context.sliceId }))));
    this.record(context, 'pushing');
    const pushed = await pushBranch(repo, run, branch, tip, pushLeaseFor(last.pushedSha, last.prNumber));
    if (!pushed.ok) return refused(lane, `Could not push ${branch}: ${pushed.reason}`);
    // Recorded before the pull request: a failure past here must not forget what `origin` now holds.
    conn.transaction(() => conn.prepare(SET_PUSHED_BRANCH).run(tip, branch, context.sliceId));
    this.record(context, 'opening_pr');
    const pr = await upsertPullRequest(repo, run, { head: branch, base: lane.target, title: title.trim() || `Relay: ${context.sliceId}`, body });
    this.assertOpen(context, 'auto-merge');
    if (!pr.ok) return refused(lane, `Could not open the pull request: ${pr.reason}`);
    const outcome: AutoMerged = lane.autoMerge
      ? await autoMergeOutcome(repo, run, pr.value.number, lane.target, tip)
      : { state: 'open', summary: `Opened pull request #${pr.value.number}` };
    const { state, summary, moved } = outcome;
    conn.transaction(() => {
      conn.prepare(SET_DELIVERY).run(branch, pr.value.number, pr.value.url, state, state === 'merged' ? lane.target : null, context.sliceId);
      if (state === 'merged') writeLanded(conn, Date.now(), { sliceId: context.sliceId, ...outcome.range });
      conn.changed('slices', context.sliceId);
    });
    if (moved) worktrees.events.emit({ type: 'branch.moved', branch: lane.target });
    return { ok: true, state, number: pr.value.number, summary };
  }

  private release(sliceId: string): void {
    const { conn } = this.options;
    conn.transaction(() => {
      conn.prepare(RELEASE).run(sliceId);
      conn.changed('slices', sliceId); // live queue counts follow a position freed
    });
    this.wakeHead();
  }

  private wakeHead(): void {
    const head = this.options.conn.prepare(HEAD_SLICE).get() as { sliceId: string } | undefined;
    if (head) this.schedule?.(head.sliceId);
  }
}
