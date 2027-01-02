// Landing several waiting slices at once: the ones queued behind the merge queue's head, on its lane, are stacked onto it
// in the head's own build worktree (whose installs and caches are warm), so one check covers them all and the branch moves
// once. The stack is detached, so no branch moves until then. Git refs alone say what a crash interrupted: no table does.
import type { WorkflowStep } from '@relay-v3/contract';
import { writeLanded, type LandedRange, type SqlConnection } from '@relay-v3/storage';
import { hasOpenCheck } from '../pipeline/acceptance-gate';
import { readSliceDelivery, type SliceDelivery } from '../pipeline/delivery-target';
import { checkGuardrails } from '../pipeline/project-check';
import { pendingResolution } from '../pipeline/resolve-conflict';
import {
  backToBranch, carriedRefs, CARRIED_FROM_REF, CARRIED_SOURCE_REF, CARRIED_TO_REF, changedPaths, currentBranch, deleteRefs, gitTest,
  isAncestor, refOf, revParse, runGit, UNTESTED_REF, writeRefs,
} from './git';
import { fastForwardBranch } from './milestone-branch';
import type { Worktree, Worktrees } from './worktrees';

/** The most slices one check covers, the head included. */
export const MAX_MERGE_BATCH = 4;

interface BatchDeps {
  readonly conn: SqlConnection;
  readonly worktrees: Worktrees;
}

/** The local branch a batch lands on, at the commit it is stacked onto. */
interface BatchLane {
  readonly branch: string;
  readonly base: string;
  /** Where the branch is checked out when it is a milestone's preview worktree. */
  readonly worktreeDir?: string;
}

interface BatchSlice {
  readonly sliceId: string;
  readonly runId: string;
}

interface BatchMember extends BatchSlice {
  readonly build: Worktree;
  readonly branch: string;
  /** The build's own branch tip it was stacked from. */
  readonly sourceTip: string;
  /** Its commits in the stack: `from..to`, never empty. */
  readonly from: string;
  readonly to: string;
  readonly paths: readonly string[];
}

/** A stacked candidate, left checked out detached in the head's worktree for its one check. */
interface Batch {
  /** The head first; each member's `to` is the next one's `from`, and the last `to` is what the branch moves to. */
  readonly members: readonly BatchMember[];
  /** Every path any member changes, so a change one member makes and a later one undoes is still checked. */
  readonly paths: readonly string[];
}

/** `stale`: something changed under the check, so the queue is read and checked again; otherwise the branch refused to move. */
type Publication =
  | { readonly ok: true; readonly landed: readonly LandedRange[] }
  | { readonly ok: false; readonly stale: boolean; readonly reason: string };

const QUEUED = `SELECT s.id AS sliceId, p.run_id AS runId, s.current_step AS step, r.pipeline_json AS workflow,
    (s.state = 'active' AND s.hold_code IS NULL AND p.next_retry_at IS NULL) AS runnable,
    EXISTS (SELECT 1 FROM step_dispatches AS d WHERE d.run_id = p.run_id AND d.ended_at IS NULL) AS running
  FROM pipeline_runtime AS p JOIN slices AS s ON s.id = p.slice_id JOIN runs AS r ON r.id = p.run_id
  WHERE p.merge_queue_seq IS NOT NULL ORDER BY p.merge_queue_seq LIMIT ?`;
const STILL_QUEUED = `SELECT 1 FROM slices AS s JOIN pipeline_runtime AS p ON p.slice_id = s.id
  WHERE s.id = ? AND p.run_id = ? AND p.merge_queue_seq IS NOT NULL AND s.state = 'active' AND s.hold_code IS NULL`;
const RUN_PIPELINE = 'SELECT pipeline_json AS workflow FROM runs WHERE id = ?';
const SET_LANDED = 'UPDATE slices SET landed_branch = ? WHERE id = ?';
const SET_MERGED = "UPDATE worktrees SET state = 'merged' WHERE id = ? AND removed_at IS NULL";

interface Queued extends BatchSlice {
  readonly step: string;
  readonly workflow: string;
  readonly runnable: number;
  readonly running: number;
}

type Merging = Pick<WorkflowStep, 'step_name' | 'step_type' | 'checkBeforeMerge' | 'checkNames'>;

const stepIn = (workflow: string, name: string): Merging | undefined =>
  (JSON.parse(workflow) as { steps: Merging[] }).steps.find((each) => each.step_name === name);

/** The check names the run's merge step picks; undefined when it runs them all. */
export function mergeCheckNames(conn: SqlConnection, runId: string, stepName: string): readonly string[] | undefined {
  const run = conn.prepare(RUN_PIPELINE).get(runId) as { workflow: string } | undefined;
  return run && stepIn(run.workflow, stepName)?.checkNames;
}

/** The same for two merges that run the same checks, so one batch check covers both. */
const selectionKey = (names: readonly string[] = []): string => JSON.stringify(names.map((name) => name.trim().toLowerCase()).sort());

/** Waiting at its merge step, with nothing of it under way, to run the checks `selection` names. */
function waitsToMerge({ step, workflow, runnable, running }: Queued, selection: string): boolean {
  if (runnable !== 1 || running !== 0) return false;
  const merge = stepIn(workflow, step);
  // A slice with checks off is never stacked into another's batch check: it ends the batch.
  return merge?.step_type === 'merge' && merge.checkBeforeMerge !== false && selectionKey(merge.checkNames) === selection;
}

/** Which local branch a delivery lands on: the target, or one milestone's; null for a pull request (a fix's included), which never batches. */
export function laneKey(delivery: SliceDelivery | undefined): string | null {
  if (!delivery || delivery.prFix !== null) return null;
  const { target } = delivery;
  if (target.mode === 'direct') return 'direct';
  return target.mode === 'milestone_branch' ? `milestone:${target.milestone.id}` : null;
}

/**
 * The slices queued right behind the head on its lane, in queue order. It ends at the first one that is on another lane,
 * not simply waiting, picking different checks, to be checked on its own or still owing the owner a check's sign-off, so no slice ever lands ahead of one queued before it that it may depend on.
 */
function followers(conn: SqlConnection, head: BatchSlice, alone: (runId: string) => boolean): BatchSlice[] {
  const [first, ...rest] = conn.prepare(QUEUED).all(MAX_MERGE_BATCH) as unknown as Queued[];
  const lane = laneKey(readSliceDelivery(conn, head.sliceId));
  // A slice owing a sign-off is checked solo, so its checks are ruled before anything lands with it.
  if (first?.sliceId !== head.sliceId || lane === null || hasOpenCheck(conn, head.sliceId)) return [];
  const selection = selectionKey(stepIn(first.workflow, first.step)?.checkNames);
  const end = rest.findIndex((each) => !waitsToMerge(each, selection) || alone(each.runId) || hasOpenCheck(conn, each.sliceId) || laneKey(readSliceDelivery(conn, each.sliceId)) !== lane);
  return (end === -1 ? rest : rest.slice(0, end)).map(({ sliceId, runId }) => ({ sliceId, runId }));
}

interface Candidate extends BatchSlice {
  readonly build: Worktree;
  readonly branch: string;
  readonly sourceTip: string;
  /** Where its own commits leave the lane: what they are replayed from. */
  readonly fork: string;
}

/** The slice's build, when it is on its branch with everything committed and holds its own commits over this lane. */
async function candidateOf({ worktrees }: BatchDeps, slice: BatchSlice, lane: BatchLane, signal: AbortSignal): Promise<Candidate | null> {
  const build = worktrees.buildFor(slice.runId);
  if (build?.state !== 'ready' || !build.branch) return null;
  const ref = `refs/heads/${build.branch}`;
  if ((await currentBranch(build.path, signal)) !== ref || (await runGit(build.path, ['status', '--porcelain'], signal)) !== '') return null;
  const repo = worktrees.project.repoDir;
  const sourceTip = await revParse(repo, ref);
  const { baseCommit } = build;
  if (sourceTip === baseCommit || !(await isAncestor(repo, baseCommit, lane.base)) || !(await isAncestor(repo, baseCommit, sourceTip))) return null;
  const fork = (await runGit(repo, ['merge-base', lane.base, sourceTip], signal)).trim();
  return { ...slice, build, branch: build.branch, sourceTip, fork };
}

/** A follower's build as it was checked, or null: it also must not be untested or mid-recovery. The stack is set up once, before its check. */
async function followerOf(deps: BatchDeps, slice: BatchSlice, lane: BatchLane, signal: AbortSignal): Promise<Candidate | null> {
  const repo = deps.worktrees.project.repoDir;
  if ((await refOf(repo, UNTESTED_REF(slice.runId))) !== null || (await pendingResolution(deps.worktrees, slice.runId))) return null;
  return candidateOf(deps, slice, lane, signal);
}

/** Replay settings no repository may turn on: each would write outside the detached stack. */
const DETACHED_REBASE = ['-c', 'rebase.updateRefs=false', '-c', 'rebase.autoStash=false', '-c', 'rerere.enabled=false', 'rebase', '--quiet'];

/** Replays the candidate's commits onto `onto` in `path`; null, back on `onto`, when they conflict or are all there already. */
async function stackOne(path: string, onto: string, candidate: Candidate, signal: AbortSignal): Promise<BatchMember | null> {
  const { fork, ...slice } = candidate;
  await runGit(path, ['checkout', '--detach', '--quiet', slice.sourceTip], signal);
  const replayed = await gitTest(path, [...DETACHED_REBASE, '--onto', onto, fork], signal);
  const to = replayed ? await revParse(path, 'HEAD') : onto;
  if (to === onto) {
    await backToBranch(path, onto, signal);
    return null;
  }
  return { ...slice, from: onto, to, paths: await changedPaths(path, onto, to) };
}

/**
 * Stacks the slices waiting behind `head` onto it in its worktree. Null when there is nothing to batch (the head is then
 * back on its branch, to merge alone); a follower that cannot join is left out and stays queued.
 * `replaying` is called once, just before the first commit is replayed.
 */
export async function stackBatch(
  deps: BatchDeps, lane: BatchLane, head: BatchSlice, signal: AbortSignal, alone: (runId: string) => boolean, replaying: () => void,
): Promise<Batch | null> {
  const waiting = followers(deps.conn, head, alone);
  const own = deps.worktrees.buildFor(head.runId);
  if (waiting.length === 0 || !own?.branch) return null;
  const { path, branch } = own;
  // A stack the engine died in leaves the worktree detached, maybe mid-rebase.
  if ((await currentBranch(path, signal)) !== `refs/heads/${branch}`) await backToBranch(path, branch, signal);
  const first = await candidateOf(deps, head, lane, signal);
  if (!first) return null;
  const members: BatchMember[] = [];
  try {
    replaying();
    const led = await stackOne(path, lane.base, first, signal);
    if (led) {
      let tip = led.to;
      for (const slice of waiting) {
        const candidate = await followerOf(deps, slice, lane, signal);
        const member = candidate && (await stackOne(path, tip, candidate, signal));
        if (!member) continue;
        members.push(member);
        tip = member.to;
      }
      if (members.length > 0) {
        const all = [led, ...members];
        return { members: all, paths: [...new Set(all.flatMap((member) => member.paths))].sort() };
      }
    }
  } catch (error) {
    await backToBranch(path, branch);
    throw error;
  }
  await backToBranch(path, branch);
  signal.throwIfAborted();
  return null;
}

interface GuardPolicy {
  readonly ownerRev: number;
  readonly utcDay: string;
}

type CheckedMember = BatchMember & GuardPolicy;

export function policyCurrent(conn: SqlConnection, { ownerRev, utcDay }: GuardPolicy): boolean {
  return conn.prepare('SELECT owners_rev FROM project_settings WHERE id = 1').get()?.['owners_rev'] === ownerRev
    && new Date().toISOString().slice(0, 10) === utcDay;
}

/** Only the last tree exists on disk. Keep each verdict tied to its own consecutive range. */
export async function guardBatch(conn: SqlConnection, { members }: Batch, signal: AbortSignal) {
  const path = members[0]!.build.path;
  const checked: CheckedMember[] = [];
  for (const member of members) {
    const { from, to } = member;
    const guard = await checkGuardrails(conn, path, { from, to, materialized: member === members.at(-1), signal });
    if (!guard.passed) return guard;
    const { ownerRev, utcDay } = guard.basis;
    checked.push({ ...member, ownerRev, utcDay });
  }
  return { passed: true, members: checked } as const;
}

/** Why the batch can no longer land as it was checked, or null. */
async function changedSince({ conn, worktrees }: BatchDeps, lane: BatchLane, members: readonly CheckedMember[]): Promise<string | null> {
  const repo = worktrees.project.repoDir;
  if ((await refOf(repo, `refs/heads/${lane.branch}`)) !== lane.base) return `${lane.branch} moved while the batch was checked`;
  for (const member of members) {
    if ((await refOf(repo, `refs/heads/${member.branch}`)) !== member.sourceTip) return `${member.branch} changed while the batch was checked`;
  }
  if (await revParse(members[0]!.build.path, 'HEAD') !== members.at(-1)!.to) return 'The checked batch changed';
  const first = members[0]!;
  if (!policyCurrent(conn, first) || members.some(m => m.ownerRev !== first.ownerRev || m.utcDay !== first.utcDay)) {
    return 'Guardrails changed while the batch was checked';
  }
  const gone = members.find((member) => !conn.prepare(STILL_QUEUED).get(member.sliceId, member.runId));
  return gone ? `Slice ${gone.sliceId} left the merge queue while the batch was checked` : null;
}

/** Records the landed slices and their builds as merged, all in one transaction, then drops the refs that would recover it. */
async function settle(
  { conn, worktrees }: BatchDeps, lane: BatchLane, landed: readonly (LandedRange & { readonly runId: string; readonly build: Worktree })[],
): Promise<void> {
  const at = Date.now();
  conn.transaction(() => {
    for (const { sliceId, from, to, paths, build } of landed) {
      conn.prepare(SET_LANDED).run(lane.branch, sliceId);
      writeLanded(conn, at, { sliceId, from, to, paths });
      conn.prepare(SET_MERGED).run(build.id);
      conn.changed('slices', sliceId);
      conn.changed('worktrees', build.id);
    }
  });
  for (const { build } of landed) worktrees.events.emit({ type: 'worktree.changed', path: build.path });
  await deleteRefs(worktrees.project.repoDir, landed.flatMap(({ runId }) => [UNTESTED_REF(runId), ...carriedRefs(runId)]));
}

/**
 * Lands a batch whose check passed: each member's range is kept in refs, then the lane's branch moves once to the tip of
 * the stack and every slice is recorded as landed. Refused, with nothing moved, when anything changed since it was stacked.
 */
export async function publishBatch(deps: BatchDeps, lane: BatchLane, members: readonly CheckedMember[], signal: AbortSignal): Promise<Publication> {
  const repo = deps.worktrees.project.repoDir;
  const changed = await changedSince(deps, lane, members);
  if (changed) return { ok: false, stale: true, reason: changed };
  signal.throwIfAborted();
  await writeRefs(repo, members.flatMap(({ runId, sourceTip, from, to }) => [
    [CARRIED_SOURCE_REF(runId), sourceTip], [CARRIED_FROM_REF(runId), from], [CARRIED_TO_REF(runId), to],
  ] as const));
  const refused = await fastForwardBranch(repo, lane.branch, lane.base, members.at(-1)!.to, lane.worktreeDir);
  if (refused) {
    await deleteRefs(repo, members.flatMap(({ runId }) => carriedRefs(runId)));
    return { ok: false, stale: false, reason: refused };
  }
  deps.worktrees.events.emit({ type: 'branch.moved', branch: lane.branch });
  await settle(deps, lane, members);
  return { ok: true, landed: members.map(({ sliceId, from, to, paths }) => ({ sliceId, from, to, paths })) };
}

/**
 * Settles a slice whose batch moved the branch before the engine could record it, and returns what it landed. Null, its
 * refs dropped, when the branch never moved or the slice was rebuilt since: it merges as usual.
 */
export async function recoverCarried(deps: BatchDeps, lane: BatchLane, slice: BatchSlice): Promise<LandedRange | null> {
  const { worktrees } = deps;
  const repo = worktrees.project.repoDir;
  const [source, from, to] = await Promise.all(carriedRefs(slice.runId).map((ref) => refOf(repo, ref)));
  if (!source && !from && !to) return null;
  const build = worktrees.buildFor(slice.runId);
  if (source && from && to && build?.branch && (await refOf(repo, `refs/heads/${build.branch}`)) === source
    && !(await hasEdits(build, build.branch)) && (await isAncestor(repo, to, lane.base))) {
    const landed = { sliceId: slice.sliceId, from, to, paths: await changedPaths(repo, from, to) };
    await settle(deps, lane, [{ ...landed, runId: slice.runId, build }]);
    return landed;
  }
  await deleteRefs(repo, carriedRefs(slice.runId));
  return null;
}

/** Uncommitted work on the build's own branch: written since it was stacked. A detached worktree holds only the stack. */
async function hasEdits(build: Worktree, branch: string): Promise<boolean> {
  return (await currentBranch(build.path)) === `refs/heads/${branch}` && (await runGit(build.path, ['status', '--porcelain'])) !== '';
}
