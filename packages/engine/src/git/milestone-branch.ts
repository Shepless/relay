// A milestone's own branch (`delivery_mode = milestone_branch`): slices land on it one by one, its preview worktree follows,
// and the milestone then lands on the target branch whole, directly or as one combined pull request. Also settles the
// open pull requests Relay raised once GitHub reports them merged or closed.
import { writeLanded, type LandedRange, type SqlConnection } from '@relay-v3/storage';
import { realpath } from 'node:fs/promises';
import { formatMilestoneBranch, pickAvailableBranch, resolveBranchContext } from './branch-name';
import { backToBranch, changedPaths, currentBranch, gitStatus, gitTest, isAncestor, refOf, revParse, runGit } from './git';
import { listPullRequestsForSync, probeGitHub, pushBranch, pushLeaseFor, upsertPullRequest, type PullRequestRef, type RunCommand } from './github';
import type { Worktree, Worktrees } from './worktrees';

interface MilestoneRow {
  readonly id: string;
  readonly code: string | null;
  readonly title: string;
  readonly branchName: string | null;
  readonly prNumber: number | null;
  readonly prState: string | null;
  readonly pushedSha: string | null;
}

const MILESTONE = 'SELECT id, code, title, branch_name AS branchName, pr_number AS prNumber, pr_state AS prState, pr_pushed_sha AS pushedSha FROM milestones WHERE id = ?';
const SET_BRANCH = 'UPDATE milestones SET branch_name = ? WHERE id = ? AND branch_name IS NULL';
const CLEAR_BRANCH = 'UPDATE milestones SET branch_name = NULL WHERE id = ?';
const SET_PR = 'UPDATE milestones SET pr_number = ?, pr_url = ?, pr_state = ? WHERE id = ?';
const SET_PUSHED = 'UPDATE milestones SET pr_pushed_sha = ? WHERE id = ?';
const UNFINISHED = "SELECT count(*) AS n FROM slices WHERE milestone_id = ? AND state IN ('queued', 'active')";
const LANDED_SLICES = "SELECT id, title FROM slices WHERE milestone_id = ? AND landed_branch = ? AND state IN ('completed', 'released') ORDER BY position, id";
const SLICES_ON_BRANCH = 'SELECT id, landed_to AS landedTo FROM slices WHERE milestone_id = ? AND landed_branch = ?';
/** `?4`: the ids to move, as a JSON array; null moves every slice on the branch. */
const RETARGET_SLICES = `UPDATE slices SET landed_branch = ?1 WHERE milestone_id = ?2 AND landed_branch = ?3
  AND (?4 IS NULL OR id IN (SELECT value FROM json_each(?4))) RETURNING id`;
const OPEN_SLICE_PRS = "SELECT id, pr_number AS number FROM slices WHERE pr_state = 'open'";
const OPEN_MILESTONE_PRS = "SELECT id, pr_number AS number FROM milestones WHERE pr_state = 'open'";
const SET_SLICE_PR_STATE = 'UPDATE slices SET pr_state = ?, landed_branch = ? WHERE id = ?';
const SET_MILESTONE_PR_STATE = 'UPDATE milestones SET pr_state = ? WHERE id = ?';

/**
 * The milestone's branch and its managed preview worktree, made from the target branch on first use and recorded in
 * `milestones.branch_name`. One already there is returned as it is, its folder restored if it was lost.
 */
export async function ensureMilestoneBranch(
  conn: SqlConnection, worktrees: Worktrees, milestone: { readonly id: string; readonly code: string | null; readonly branchName: string | null },
): Promise<{ readonly branch: string; readonly worktree: Worktree }> {
  // A saved name is kept verbatim: its pull request and checkouts already use it. Re-read, since the caller's row may predate a parallel first use.
  const saved = milestone.branchName ?? (conn.prepare(MILESTONE).get(milestone.id) as { branchName: string | null } | undefined)?.branchName ?? null;
  const picked = saved ?? await pickAvailableBranch(
    worktrees.project.repoDir,
    formatMilestoneBranch({ ...resolveBranchContext(conn, { milestoneId: milestone.id }), fallbackId: milestone.id }),
  );
  const worktree = await worktrees.ensureMilestoneWorktree(milestone.id, picked, await worktrees.mainHead());
  // A first use already in flight (or a live worktree) hands back its own branch, which seeing it in `refs/heads` made us
  // pick past: that branch is the milestone's, never the unmade one we picked.
  const branch = worktree.branch ?? picked;
  conn.transaction(() => (conn.prepare(SET_BRANCH).run(branch, milestone.id), conn.changed('milestones', milestone.id)));
  return { branch, worktree };
}

/**
 * Moves `branch` from `from` to `tip` by fast-forward: through `merge` where the branch is checked out (the repository
 * folder, or `worktreeDir`), so its files follow, else by moving the ref only if it is still at `from`. Says why when
 * the branch moved meanwhile or a checkout is in the way; null once it is at `tip`. A `worktreeDir` that no longer has
 * the branch checked out (detached by an interrupted landing) is refused, since merging there would leave the ref behind.
 * So is a branch checked out in any other worktree, whose files and index the move would leave stale.
 */
export async function fastForwardBranch(repoDir: string, branch: string, from: string, tip: string, worktreeDir?: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const head = await revParse(repoDir, ref);
  if (head !== from) return `${branch} moved to ${head.slice(0, 12)} while landing: the merge runs again on it`;
  const checkedOutIn = worktreeDir ?? ((await checksOut(repoDir, ref)) ? repoDir : null);
  if (worktreeDir && (await currentBranch(worktreeDir)) !== ref) return `${branch} is not checked out in ${worktreeDir}: the merge runs again once it is`;
  const other = await otherCheckout(repoDir, ref, checkedOutIn);
  if (other !== null) return `${branch} is also checked out in ${other}: switch that folder to another branch, then retry`;
  if (!checkedOutIn) return (await runGit(repoDir, ['update-ref', ref, tip, from]), null);
  try {
    await runGit(checkedOutIn, ['merge', '--ff-only', '--quiet', tip]);
    return null;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return `Could not fast-forward ${branch} checked out in ${checkedOutIn} (local changes in the way? commit or discard them, then retry): ${why}`;
  }
}

/**
 * Brings local `branch` up to `tip` after `tip` reached origin another way (a fix pushed onto the milestone's pull request),
 * by fast-forward where it is checked out, so the next push of the local branch carries `tip`. Null once local holds `tip`
 * or has no such branch; else why it cannot follow, and origin's `tip` must not be recorded as what Relay pushed.
 */
export async function followPushedTip(repoDir: string, branch: string, tip: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const local = await refOf(repoDir, ref);
  if (local === null || local === tip) return null;
  if (!(await isAncestor(repoDir, local, tip))) return `local ${branch} has commits origin lacks, so it cannot follow ${tip.slice(0, 12)}`;
  return fastForwardBranch(repoDir, branch, local, tip, (await otherCheckout(repoDir, ref, null)) ?? undefined);
}

/** A worktree other than `expected` that has `ref` checked out, or null; one whose folder is gone holds nothing. */
async function otherCheckout(repoDir: string, ref: string, expected: string | null): Promise<string | null> {
  const listed = (await runGit(repoDir, ['worktree', 'list', '--porcelain'])).split('\n\n').map((block) => block.split('\n'));
  const holders = listed.filter((lines) => lines.includes(`branch ${ref}`) && !lines.some((line) => line.startsWith('prunable')))
    .map((lines) => (lines[0] ?? '').slice('worktree '.length));
  if (holders.length === 0) return null;
  const real = (path: string): Promise<string> => realpath(path).catch(() => path);
  const own = expected === null ? null : await real(expected);
  for (const holder of holders) if ((await real(holder)) !== own) return holder;
  return null;
}

/** Whether `repoDir`'s own working tree has `ref` checked out; a bare repository's HEAD names a branch but has no files to move. */
async function checksOut(repoDir: string, ref: string): Promise<boolean> {
  if ((await runGit(repoDir, ['rev-parse', '--is-bare-repository'])).trim() === 'true') return false;
  return (await currentBranch(repoDir)) === ref;
}

/**
 * Pushes local `branch` to `origin` after work landed on it: never forced, so nothing on `origin` is overwritten. Silent
 * without an `origin`. A push that fails (offline, rejected) never undoes the landing: `warning` is what to add to the
 * step's summary, empty otherwise. `pushed`: the commit `origin` now holds, or null when nothing went up.
 */
export async function pushIfConfigured(repo: string, branch: string, run: RunCommand): Promise<{ readonly pushed: string | null; readonly warning: string }> {
  if (!(await run('git', ['remote', 'get-url', 'origin'], repo)).ok) return { pushed: null, warning: '' };
  // Read through `run`, which reports a failure rather than throwing: the branch has already moved, so nothing here may fail the landing.
  const head = await run('git', ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], repo);
  const tip = head.ok ? head.stdout.trim() : '';
  const result = head.ok ? await run('git', ['push', '--quiet', 'origin', `${tip}:refs/heads/${branch}`], repo) : head;
  if (result.ok) return { pushed: tip, warning: '' };
  // The URL git quotes may carry a token; the rejection line says more than the command git was given.
  const lines = result.reason.replace(/\/\/[^/\s@]+@/g, '//').split('\n').map((line) => line.trim()).filter(Boolean);
  const why = (lines.find((line) => /rejected|fatal:/.test(line)) ?? lines[0] ?? 'unknown error').slice(0, 200);
  console.warn(`relay-engine: could not push ${branch} to origin: ${why}`);
  return { pushed: null, warning: `. Warning: merged locally, but ${branch} could not be pushed to origin (${why})` };
}

/**
 * Deletes a landed milestone's branch on `origin`, only while it is still at the commit Relay last pushed there. Left
 * behind, it would reject the pushes of a branch made again under the same name. Best effort: the landing stands either way.
 */
async function dropPushedBranch({ conn, worktrees, run }: MilestoneLandingDeps, milestoneId: string, branch: string, pushedSha: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const dropped = await run('git', ['push', '--quiet', `--force-with-lease=${ref}:${pushedSha}`, 'origin', `:${ref}`], worktrees.project.repoDir);
  if (dropped.ok) conn.transaction(() => conn.prepare(SET_PUSHED).run(null, milestoneId));
  else console.warn(`relay-engine: left ${branch} on origin: it could not be deleted, or no longer holds what Relay pushed`);
}

/** What bringing the local target up to origin's did: the move it made, if any, and why it does not hold all of origin's commits (null once it does). */
interface TargetSync {
  readonly moved: { readonly from: string; readonly to: string } | null;
  readonly stuck: string | null;
}

/**
 * Brings the local target branch up to `origin/<target>` by fast-forward (through `merge` where it is checked out, else
 * by moving the ref), so builds, release checks and tags see what a merged pull request left there. Stuck when offline,
 * diverged, or a checkout with local changes in the way. Nothing is lost then: the next sync or landing tries again.
 */
export async function syncTargetBranch(repo: string, run: RunCommand, target: string): Promise<TargetSync> {
  const stuck = (why: string): TargetSync => ({ moved: null, stuck: why });
  const fetched = await run('git', ['fetch', 'origin', target], repo);
  if (!fetched.ok) return stuck(`Could not fetch ${target} from origin: ${fetched.reason}`);
  const [local, remote] = await Promise.all([refOf(repo, `refs/heads/${target}`), refOf(repo, `refs/remotes/origin/${target}`)]);
  if (!local || !remote) return stuck(`${local ? `origin/${target}` : `The local branch ${target}`} does not exist`);
  if (await isAncestor(repo, remote, local)) return { moved: null, stuck: null };
  if (!(await isAncestor(repo, local, remote))) return stuck(`Local ${target} has diverged from origin/${target}: reconcile them, then retry`);
  const refused = await fastForwardBranch(repo, target, local, remote);
  return refused === null ? { moved: { from: local, to: remote }, stuck: null } : stuck(refused);
}

/** What landing a milestone did: its commits' move on the target branch (direct), or the combined pull request (pull_request). */
type MilestoneLanding =
  | { readonly ok: true; readonly mode: 'direct'; readonly from: string; readonly to: string; readonly paths: readonly string[]; readonly warning: string }
  | { readonly ok: true; readonly mode: 'pull_request'; readonly pullRequest: PullRequestRef }
  | { readonly ok: false; readonly reason: string };

interface MilestoneLandingDeps {
  readonly conn: SqlConnection;
  readonly worktrees: Worktrees;
  readonly run: RunCommand;
  readonly now: () => number;
  /** Runs the project's tests in the milestone worktree rebased onto the target branch. */
  retest(worktree: Worktree, signal: AbortSignal): Promise<{ readonly passed: boolean; readonly summary: string }>;
}

const AUTO_PUSH = 'SELECT auto_push AS autoPush FROM project_settings WHERE id = 1';

const refuse = (reason: string): MilestoneLanding => ({ ok: false, reason });

/** Lands milestone `milestoneId`'s branch on the target branch (`direct`) or opens one combined pull request for it (`pull_request`). */
export async function landMilestoneBranch(deps: MilestoneLandingDeps, milestoneId: string, mode: 'direct' | 'pull_request', signal: AbortSignal): Promise<MilestoneLanding> {
  const { conn } = deps;
  const milestone = conn.prepare(MILESTONE).get(milestoneId) as unknown as MilestoneRow | undefined;
  if (!milestone?.branchName) return refuse('The milestone has no branch to land');
  const unfinished = (conn.prepare(UNFINISHED).get(milestoneId) as { n: number }).n;
  if (unfinished > 0) return refuse(`${unfinished} slice(s) of the milestone are still queued or active`);
  return mode === 'direct' ? landDirect(deps, milestone, milestone.branchName, signal) : landAsPullRequest(deps, milestone, milestone.branchName);
}

/** Rebases the milestone branch onto the target when it moved, tests it again, fast-forwards the target and tidies the branch away. */
async function landDirect(deps: MilestoneLandingDeps, milestone: MilestoneRow, branch: string, signal: AbortSignal): Promise<MilestoneLanding> {
  const { conn, worktrees } = deps;
  const repo = worktrees.project.repoDir;
  const target = worktrees.project.mainBranch;
  const worktree = (await ensureMilestoneBranch(conn, worktrees, milestone)).worktree;
  const main = await worktrees.mainHead();
  let tip = await revParse(repo, `refs/heads/${branch}`);
  if (!(await isAncestor(repo, main, tip))) {
    // An earlier landing interrupted while detached left the worktree off its branch: put it back before starting again.
    if ((await currentBranch(worktree.path)) !== `refs/heads/${branch}`) await backToBranch(worktree.path, branch);
    const rebased = await rebaseAndRetest(deps, worktree, branch, main, signal);
    if (!rebased.ok) return rebased;
    tip = rebased.tip;
    // The rebase rewrote the slices' commits: record the new ones now, as the target may yet refuse them and a pull request land them instead.
    const landing = { from: main, to: tip, paths: await changedPaths(repo, main, tip) };
    conn.transaction(() => retargetSlices(conn, milestone.id, branch, branch, landing, deps.now()));
  }
  signal.throwIfAborted();
  const stuck = await fastForwardBranch(repo, target, main, tip);
  if (stuck) return refuse(stuck);
  await worktrees.removeMilestoneWorktree(milestone.id);
  await gitTest(repo, ['branch', '-D', branch]);
  const paths = tip === main ? [] : await changedPaths(repo, main, tip);
  conn.transaction(() => {
    conn.prepare(CLEAR_BRANCH).run(milestone.id);
    retargetSlices(conn, milestone.id, branch, target, tip === main ? null : { from: main, to: tip, paths }, deps.now());
    conn.changed('milestones', milestone.id);
  });
  const autoPush = (conn.prepare(AUTO_PUSH).get() as { autoPush: number }).autoPush === 1;
  const { pushed, warning } = autoPush ? await pushIfConfigured(repo, target, deps.run) : { pushed: null, warning: '' };
  // Only once origin's target holds the work; an open pull request still needs its branch until the sync settles it.
  if (pushed !== null && milestone.pushedSha !== null && milestone.prState !== 'open') await dropPushedBranch(deps, milestone.id, branch, milestone.pushedSha);
  return { ok: true, mode: 'direct', from: main, to: tip, paths, warning };
}

/**
 * Rebases the milestone worktree onto `main` detached, so the branch keeps its tested commits until the rebased tree
 * passes, then moves the branch there. Any refusal or failure (an abort included) puts the worktree back on its branch.
 */
async function rebaseAndRetest(
  deps: MilestoneLandingDeps, worktree: Worktree, branch: string, main: string, signal: AbortSignal,
): Promise<{ readonly ok: true; readonly tip: string } | { readonly ok: false; readonly reason: string }> {
  const target = deps.worktrees.project.mainBranch;
  const repo = deps.worktrees.project.repoDir;
  const before = await revParse(repo, `refs/heads/${branch}`);
  try {
    await runGit(worktree.path, ['checkout', '--detach', '--quiet'], signal);
    if (!(await gitTest(worktree.path, ['rebase', '--quiet', main], signal))) {
      await backToBranch(worktree.path, branch);
      return { ok: false, reason: `${branch} conflicts with ${target} at ${main.slice(0, 12)}` };
    }
    // The worktree may predate its setup, or the rebase may have changed a lockfile.
    await deps.worktrees.prepareMilestoneWorktree(worktree, signal);
    const retest = await deps.retest({ ...worktree, baseCommit: main }, signal);
    if (!retest.passed) {
      await backToBranch(worktree.path, branch);
      return { ok: false, reason: `Tests failed after rebasing ${branch} onto ${target}: ${retest.summary}` };
    }
    // A slice may have landed on the branch while the retest ran: `-B` would overwrite its commits, so start again on them.
    const now = await revParse(repo, `refs/heads/${branch}`);
    if (now !== before) {
      await backToBranch(worktree.path, branch);
      return { ok: false, reason: `${branch} moved to ${now.slice(0, 12)} while landing: the landing runs again on it` };
    }
    await runGit(worktree.path, ['reset', '--hard', '--quiet'], signal);
    await runGit(worktree.path, ['clean', '-fd', '--quiet'], signal);
    await runGit(worktree.path, ['checkout', '--quiet', '-B', branch], signal);
    return { ok: true, tip: await revParse(worktree.path, 'HEAD') };
  } catch (error) {
    if ((await currentBranch(worktree.path)) !== `refs/heads/${branch}`) await backToBranch(worktree.path, branch);
    throw error;
  }
}

type LandingRange = Omit<LandedRange, 'sliceId'>;

/**
 * Moves the milestone's slices recorded as landed on `branch` to `target`, telling each slice's views. Its commits are
 * rewritten as they land (rebased, or squashed on GitHub), so each slice keeps the range the milestone landed as, when known.
 * `only`: the slices that landed, when some stay on the branch.
 */
function retargetSlices(
  conn: SqlConnection, milestoneId: string, branch: string, target: string, landing: LandingRange | null, at: number, only: readonly string[] | null = null,
): void {
  const rows = conn.prepare(RETARGET_SLICES).all(target, milestoneId, branch, only && JSON.stringify(only)) as { id: string }[];
  for (const row of rows) {
    if (landing) writeLanded(conn, at, { sliceId: row.id, ...landing });
    conn.changed('slices', row.id);
  }
}

/**
 * What a merged pull request changed on the target: its merge commit against that commit's first parent (null for a commit
 * with none). Undefined while the local target does not hold the merge commit, so nothing may count it as landed.
 */
export async function mergedRange(repo: string, target: string, mergeCommit: string | null): Promise<LandingRange | null | undefined> {
  if (!mergeCommit) return undefined;
  // Not yet fetched (the sync's fetch is best effort) or not on the local target: exit 1 or 128, never a failure here.
  if ((await gitStatus(repo, ['merge-base', '--is-ancestor', mergeCommit, `refs/heads/${target}`])).code !== 0) return undefined;
  const parent = await gitStatus(repo, ['rev-parse', '--verify', '--quiet', `${mergeCommit}^`]);
  if (parent.code !== 0) return null;
  const from = parent.output.trim();
  return { from, to: mergeCommit, paths: await changedPaths(repo, from, mergeCommit) };
}

/** Pushes the milestone branch and opens, or updates, the one pull request that lands all its slices. */
async function landAsPullRequest(deps: MilestoneLandingDeps, milestone: MilestoneRow, branch: string): Promise<MilestoneLanding> {
  const { conn, worktrees, run } = deps;
  const repo = worktrees.project.repoDir;
  const probe = await probeGitHub(repo, run);
  if (!probe.canOpen) return refuse(probe.reason ?? 'GitHub is not available');
  // Pushed by commit, so what is recorded is what `origin` got even if a slice lands on the branch meanwhile.
  const tip = await revParse(repo, `refs/heads/${branch}`);
  const pushed = await pushBranch(repo, run, branch, tip, pushLeaseFor(milestone.pushedSha, milestone.prNumber));
  if (!pushed.ok) return refuse(`Could not push ${branch}: ${pushed.reason}`);
  conn.transaction(() => conn.prepare(SET_PUSHED).run(tip, milestone.id));
  const slices = conn.prepare(LANDED_SLICES).all(milestone.id, branch) as { id: string; title: string }[];
  const heading = milestone.code ? `${milestone.code}: ${milestone.title}` : milestone.title;
  const body = `${heading}\n\n${slices.map((slice) => `- ${slice.title} (${slice.id})`).join('\n')}`;
  const pr = await upsertPullRequest(repo, run, { head: branch, base: worktrees.project.mainBranch, title: heading, body });
  if (!pr.ok) return refuse(`Could not open the pull request: ${pr.reason}`);
  conn.transaction(() => (conn.prepare(SET_PR).run(pr.value.number, pr.value.url, 'open', milestone.id), conn.changed('milestones', milestone.id)));
  return { ok: true, mode: 'pull_request', pullRequest: pr.value };
}

/** What a sync found merged on GitHub, for the caller to tell the releases: the slices whose own pull request merged, and the milestones whose combined one did. */
export interface MergedPullRequests {
  readonly sliceIds: readonly string[];
  readonly milestoneIds: readonly string[];
}

/** A pull request a sync had to leave open although it is, or may be, merged: its slice's or milestone's id, and why, for the owner to act on. */
export interface WaitingPullRequest {
  readonly id: string;
  readonly reason: string;
}

type PrSync =
  | { readonly ok: true; readonly settled: number; readonly merged: MergedPullRequests; readonly waiting: readonly WaitingPullRequest[] }
  | { readonly ok: false; readonly reason: string };

type PrSyncDeps = Pick<MilestoneLandingDeps, 'conn' | 'worktrees' | 'run' | 'now'>;

/** The newest sync of each database: the next one waits for it, so two never settle the same pull request (and tell the releases of it) twice. */
const syncing = new WeakMap<SqlConnection, Promise<unknown>>();

/**
 * Settles the open pull requests (see `settleOpenPrs`), one sync at a time. `alwaysFastForward`: also brings the local
 * target up to origin's when nothing merged just now, so an earlier fast-forward that was blocked or offline is retried.
 */
export function syncOpenPrStates(deps: PrSyncDeps, alwaysFastForward = false): Promise<PrSync> {
  const settle = async (): Promise<PrSync> => {
    const synced = await settleOpenPrs(deps);
    const justMerged = synced.ok && synced.merged.sliceIds.length + synced.merged.milestoneIds.length > 0;
    if (alwaysFastForward && !justMerged) await syncTargetBranch(deps.worktrees.project.repoDir, deps.run, deps.worktrees.project.mainBranch);
    return synced;
  };
  const next = (syncing.get(deps.conn) ?? Promise.resolve()).then(settle, settle);
  syncing.set(deps.conn, next);
  return next;
}

/**
 * Settles Relay's open slice and milestone pull requests against GitHub: a merged one lands its slices on the target
 * branch (the local target is fast-forwarded to origin's, and each slice keeps the commits its pull request landed; a
 * merged milestone's branch is tidied away, unless slices landed on it that the pull request did not hold), a closed one
 * is only marked. A merged one stays open until the local target holds its merge commit, as what has landed is eligible
 * for release. Returns how many it settled, which merged, for the caller to tell the releases, and which merged or
 * unreadable ones still wait; with no open pull request it never calls GitHub.
 */
async function settleOpenPrs(deps: PrSyncDeps): Promise<PrSync> {
  const { conn, worktrees, run } = deps;
  const slices = conn.prepare(OPEN_SLICE_PRS).all() as { id: string; number: number }[];
  const milestones = conn.prepare(OPEN_MILESTONE_PRS).all() as { id: string; number: number }[];
  if (slices.length + milestones.length === 0) return { ok: true, settled: 0, merged: { sliceIds: [], milestoneIds: [] }, waiting: [] };
  const repo = worktrees.project.repoDir;
  const target = worktrees.project.mainBranch;
  const listed = await listPullRequestsForSync(repo, run, [...slices, ...milestones].map((row) => row.number));
  if (!listed.ok) return listed;
  const settle = (rows: readonly { id: string; number: number }[]) => rows.flatMap(({ id, number }) => {
    const pull = listed.value.pulls.find((each) => each.number === number);
    return pull && pull.state !== 'open' ? [{ id, number, state: pull.state, mergeCommit: pull.mergeCommit, headCommit: pull.headCommit }] : [];
  });
  const gone = { slices: settle(slices), milestones: settle(milestones) };
  const merged = [...gone.slices, ...gone.milestones].filter((row) => row.state === 'merged');
  const { landings, waiting } = await landingsOf(repo, run, target, merged);
  const settleable = (row: { readonly id: string; readonly state: string }): boolean => row.state !== 'merged' || landings.has(row.id);
  const settledSlices = gone.slices.filter(settleable);
  const closedOrMerged = gone.milestones.filter(settleable);
  // Branch and worktree go first and idempotently: a crash after them leaves `pr_state = 'open'`, so the next sync redoes it.
  const tidied = new Map<string, TidiedBranch>();
  for (const row of closedOrMerged) if (row.state === 'merged') tidied.set(row.id, await tidyMergedBranch(deps, row));
  const settledMilestones = closedOrMerged.filter((row) => tidied.get(row.id)?.kind !== 'unknown');
  const unread = closedOrMerged.filter((row) => !settledMilestones.includes(row)).map((row) => stillWaiting(row, 'the commits it merged could not be fetched'));
  const at = deps.now();
  conn.transaction(() => {
    for (const row of settledSlices) {
      conn.prepare(SET_SLICE_PR_STATE).run(row.state, row.state === 'merged' ? target : null, row.id);
      const landing = landings.get(row.id);
      if (landing) writeLanded(conn, at, { sliceId: row.id, ...landing });
      conn.changed('slices', row.id);
    }
    for (const row of settledMilestones) {
      conn.prepare(SET_MILESTONE_PR_STATE).run(row.state, row.id);
      const branch = tidied.get(row.id);
      if (branch) landMergedSlices(conn, row.id, branch, target, landings.get(row.id) ?? null, at);
      conn.changed('milestones', row.id);
    }
  });
  return {
    ok: true, settled: settledSlices.length + settledMilestones.length,
    merged: { sliceIds: settledSlices.filter((row) => row.state === 'merged').map((row) => row.id), milestoneIds: settledMilestones.filter((row) => row.state === 'merged').map((row) => row.id) },
    waiting: [...waiting, ...unread, ...unresolvedOf([...slices, ...milestones], listed.value.unresolved)],
  };
}

const stillWaiting = ({ id, number }: { readonly id: string; readonly number: number }, why: string): WaitingPullRequest =>
  ({ id, reason: `Pull request #${number} is merged on GitHub, but ${why}` });

/** The tracked rows whose pull request could not be looked up: each stays open, and says why, as it may have merged. */
const unresolvedOf = (
  rows: readonly { readonly id: string; readonly number: number }[], unresolved: readonly { readonly number: number; readonly reason: string }[],
): WaitingPullRequest[] => unresolved.flatMap(({ number, reason }) =>
  rows.filter((row) => row.number === number).map(({ id }) => ({ id, reason: `Pull request #${number} could not be looked up on GitHub: ${reason}` })));

/** Brings the local target up to origin's, then reads what each merged pull request landed there; one it does not hold yet waits for the next sync. */
async function landingsOf(
  repo: string, run: RunCommand, target: string, merged: readonly { readonly id: string; readonly number: number; readonly mergeCommit: string | null }[],
): Promise<{ readonly landings: ReadonlyMap<string, LandingRange | null>; readonly waiting: readonly WaitingPullRequest[] }> {
  const landings = new Map<string, LandingRange | null>();
  const waiting: WaitingPullRequest[] = [];
  if (merged.length === 0) return { landings, waiting };
  const { stuck } = await syncTargetBranch(repo, run, target);
  for (const row of merged) {
    const landing = await mergedRange(repo, target, row.mergeCommit);
    if (landing !== undefined) landings.set(row.id, landing);
    else waiting.push(stillWaiting(row, `local ${target} does not hold its merge commit yet${stuck ? `. ${stuck}` : ''}`));
  }
  return { landings, waiting };
}

/**
 * What became of the branch of a milestone whose combined pull request merged: `gone` with all its slices on the target,
 * `kept` because it holds commits the pull request did not (`landed`: the slices that did merge), `none` recorded, or
 * `unknown` when the merged commits cannot be read here, which leaves the pull request for the next sync.
 */
type TidiedBranch = { readonly kind: 'gone'; readonly name: string } | { readonly kind: 'kept'; readonly name: string; readonly landed: readonly string[] }
  | { readonly kind: 'none' | 'unknown' };

/** Deletes a merged milestone's worktree and local branch, unless a slice landed on it after the pull request's last push. Safe to repeat. */
async function tidyMergedBranch({ conn, worktrees, run }: PrSyncDeps, pull: { readonly id: string; readonly number: number; readonly headCommit: string | null }): Promise<TidiedBranch> {
  const { branchName: name } = conn.prepare(MILESTONE).get(pull.id) as unknown as MilestoneRow;
  if (!name) return { kind: 'none' };
  const repo = worktrees.project.repoDir;
  const tip = await refOf(repo, `refs/heads/${name}`);
  // No tip: an earlier sync deleted the branch and was stopped before recording it.
  if (tip !== null) {
    const head = pull.headCommit;
    if (head === null || !(await holdsPullHead(repo, run, pull.number, head))) return { kind: 'unknown' };
    // Compared with the merged head, not the target: a squash merge leaves the branch off the target's history.
    // Deleted only while still at `tip`, so a slice landing meanwhile keeps it.
    const deleted = (await isAncestor(repo, tip, head)) && (await gitStatus(repo, ['update-ref', '-d', `refs/heads/${name}`, tip])).code === 0;
    if (!deleted) return { kind: 'kept', name, landed: await slicesIn(conn, repo, pull.id, name, head) };
  }
  await worktrees.removeMilestoneWorktree(pull.id);
  return { kind: 'gone', name };
}

/** Records a merged milestone's slices as landed on `target`: all of them once its branch is gone, only those the pull request held while it is kept. */
function landMergedSlices(conn: SqlConnection, milestoneId: string, branch: TidiedBranch, target: string, landing: LandingRange | null, at: number): void {
  if (branch.kind === 'gone') {
    conn.prepare(CLEAR_BRANCH).run(milestoneId);
    retargetSlices(conn, milestoneId, branch.name, target, landing, at);
  } else if (branch.kind === 'kept') retargetSlices(conn, milestoneId, branch.name, target, landing, at, branch.landed);
}

/** Whether `head`, a pull request's last commit, is in the repository, fetched from GitHub if it was pushed from elsewhere. */
async function holdsPullHead(repo: string, run: RunCommand, number: number, head: string): Promise<boolean> {
  const held = async (): Promise<boolean> => (await gitStatus(repo, ['cat-file', '-e', `${head}^{commit}`])).code === 0;
  if (await held()) return true;
  return (await run('git', ['fetch', 'origin', `refs/pull/${number}/head`], repo)).ok && held();
}

/** The slices on milestone branch `branch` whose commits `head` holds; one whose commits are unknown is left out, so it is never taken for landed. */
async function slicesIn(conn: SqlConnection, repo: string, milestoneId: string, branch: string, head: string): Promise<string[]> {
  const inside: string[] = [];
  for (const { id, landedTo } of conn.prepare(SLICES_ON_BRANCH).all(milestoneId, branch) as { id: string; landedTo: string | null }[]) {
    // By exit status: a commit since rewritten and pruned is 128, not a failure here.
    if (landedTo !== null && (await gitStatus(repo, ['merge-base', '--is-ancestor', landedTo, head])).code === 0) inside.push(id);
  }
  return inside;
}
