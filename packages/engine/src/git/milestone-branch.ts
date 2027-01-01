// A milestone's own branch (`delivery_mode = milestone_branch`): slices land on it one by one, its preview worktree follows,
// and the milestone then lands on the target branch whole, directly or as one combined pull request. Also settles the
// open pull requests Relay raised once GitHub reports them merged or closed.
import { BlobStore, DomainEventsStore, OwnersStore, writeLanded, type LandedRange, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { auditTargets } from '../events/listeners';
import { tmpdir } from 'node:os';
import { syncTargetReady } from '../events/milestones';
import { scanOutside } from '../guardrails/lookup';
import { reconcileOwners } from '../guardrails/reconcile';
import { checkGuardrails } from '../pipeline/project-check';
import { readySlice } from '../release/store';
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
const UNFINISHED = "SELECT count(*) AS n FROM slices WHERE milestone_id = ? AND state IN ('queued', 'active')";
const LANDED_SLICES = "SELECT id, title FROM slices WHERE milestone_id = ? AND landed_branch = ? AND state IN ('completed', 'released') ORDER BY position, id";
const SLICES_ON_BRANCH = 'SELECT id, landed_to AS landedTo FROM slices WHERE milestone_id = ? AND landed_branch = ? ORDER BY id';
/** `?4`: the ids to move, as a JSON array; null moves every slice on the branch. */
const RETARGET_SLICES = `UPDATE slices SET landed_branch = ?1 WHERE milestone_id = ?2 AND landed_branch = ?3
  AND (?4 IS NULL OR id IN (SELECT value FROM json_each(?4))) RETURNING id`;
const TARGET_MATCH = '(SELECT coalesce(target_branch, ?1) FROM project_settings WHERE id = 1) = ?1';
const SAME_MILESTONE = `id = ?2 AND branch_name IS ?3 AND pr_number IS ?4 AND pr_state IS ?5 AND pr_pushed_sha IS ?6 AND ${TARGET_MATCH}`;
const CLEAR_BRANCH = `UPDATE milestones SET branch_name = NULL WHERE ${SAME_MILESTONE}`;
const SET_PR = `UPDATE milestones SET pr_number = ?7, pr_url = ?8, pr_state = 'open' WHERE ${SAME_MILESTONE}`;
const SET_PUSHED = `UPDATE milestones SET pr_pushed_sha = ?7 WHERE ${SAME_MILESTONE}`;
const STALE = 'The milestone or target changed during landing';
const OPEN_PRS = `SELECT 'slice' AS owner, id, pr_number AS number, pr_pushed_sha AS pushedSha, delivery_branch AS branch,
  milestone_id AS milestoneId, landed_branch AS landed FROM slices WHERE pr_state = 'open'
  UNION ALL SELECT 'milestone' AS owner, id, pr_number AS number, pr_pushed_sha AS pushedSha, branch_name AS branch,
  id AS milestoneId, NULL AS landed FROM milestones WHERE pr_state = 'open'`;
const SET_SLICE_PR_STATE = `UPDATE slices SET pr_state = ?7, landed_branch = CASE WHEN ?7 = 'merged' THEN ?1 ELSE landed_branch END
  WHERE id = ?2 AND delivery_branch IS ?3 AND pr_number = ?4 AND pr_state = 'open' AND pr_pushed_sha IS ?5
  AND milestone_id IS ?6 AND landed_branch IS ?8 AND ${TARGET_MATCH}`;
const SET_MILESTONE_PR_STATE = `UPDATE milestones SET pr_state = ?7, branch_name = ?8 WHERE ${SAME_MILESTONE}`;
const MILESTONE_DONE = `SELECT 1 FROM milestones AS m WHERE m.id = ? AND EXISTS (SELECT 1 FROM slices WHERE milestone_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM slices AS o WHERE o.milestone_id = m.id
    AND (o.state NOT IN ('completed', 'released') OR (o.state = 'completed' AND NOT (${readySlice('o')}))))`;

function milestoneReady(conn: SqlConnection, id: string): boolean {
  return conn.prepare(MILESTONE_DONE).get(id) !== undefined;
}

interface LandingEffects {
  readonly releaseId: string | null;
  readonly reached: readonly string[];
}

export function prepareTargets(conn: SqlConnection, candidates: Set<string>, at: number): LandingEffects {
  const reached = [...candidates].filter(id => milestoneReady(conn, id));
  let releaseId: string | null = null;
  for (const milestoneId of reached) releaseId ??= syncTargetReady(conn, { milestoneId }, at);
  return { reached, releaseId };
}

/** Record only the false-to-true edge. A train must survive a crash before its driver starts. */
function commitLandings(deps: PrSyncDeps, candidates: Set<string>, write: (events: DomainEventsStore, at: number) => MergedPullRequests): void {
  const { conn } = deps;
  const at = deps.now();
  // These facts contain only identifiers and commit hashes. record() rejects overflow.
  const events = new DomainEventsStore(conn, new BlobStore(tmpdir(), 0));
  const { merged, effects } = conn.transaction(() => {
    for (const id of candidates) if (milestoneReady(conn, id)) candidates.delete(id);
    const merged = write(events, at);
    const effects = prepareTargets(conn, candidates, at);
    for (const milestoneId of effects.reached) {
      events.record({ kind: 'milestone.target_reached', subject: milestoneId, occurrence: randomUUID(), occurredAt: at,
        schemaVersion: 1, payload: { target: deps.worktrees.project.mainBranch } }, auditTargets(conn, 'milestone_completed'));
    }
    return { merged, effects };
  });
  if (merged.sliceIds.length || merged.milestoneIds.length) {
    try { deps.onCommitted?.(merged, effects); }
    catch (error) { console.error('relay-engine: following a committed landing', error); }
  }
}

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
 * Milestone worktrees a landing holds detached while it re-tests, outside the publication lock. They hold no branch, so a
 * slice may still move it; the landing then sees the move and refuses. Every such worktree is reattached under the lock.
 */
const retesting = new Set<string>();

/**
 * Moves `branch` from `from` to `tip` by fast-forward: through `merge` where the branch is checked out (the repository
 * folder, or `worktreeDir`), so its files follow, else by moving the ref only if it is still at `from`. Says why when
 * the branch moved meanwhile or a checkout is in the way; null once it is at `tip`. A `worktreeDir` that no longer has
 * the branch checked out (detached by an interrupted landing) is refused, since merging there would leave the ref behind,
 * unless a landing is re-testing in it right now (`retesting`).
 * So is a branch checked out in any other worktree, whose files and index the move would leave stale.
 */
export async function fastForwardBranch(repoDir: string, branch: string, from: string, tip: string, worktreeDir?: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const head = await revParse(repoDir, ref);
  if (head !== from) return `${branch} moved to ${head.slice(0, 12)} while landing: the merge runs again on it`;
  const held = worktreeDir && retesting.has(worktreeDir) ? undefined : worktreeDir;
  const checkedOutIn = held ?? ((await checksOut(repoDir, ref)) ? repoDir : null);
  if (held && (await currentBranch(held)) !== ref) return `${branch} is not checked out in ${worktreeDir}: the merge runs again once it is`;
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
  if (dropped.ok) conn.transaction(() => conn.prepare(
    'UPDATE milestones SET pr_pushed_sha = NULL WHERE id = ? AND branch_name IS NULL AND pr_pushed_sha = ?',
  ).run(milestoneId, pushedSha));
  else console.warn(`relay-engine: left ${branch} on origin: it could not be deleted, or no longer holds what Relay pushed`);
}

/** What bringing the local target up to origin's did: the move it made, if any, and why it does not hold all of origin's commits (null once it does). */
interface TargetSync {
  readonly moved: { readonly from: string; readonly to: string } | null;
  readonly stuck: string | null;
}

async function fetchPullRequestBase(repo: string, run: RunCommand, target: string) {
  const ref = `refs/remotes/origin/${target}`;
  const fetched = await run('git', ['fetch', 'origin', `+refs/heads/${target}:${ref}`], repo);
  return fetched.ok ? refOf(repo, ref) : null;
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
  readonly onCommitted?: (merged: MergedPullRequests, effects: LandingEffects) => void;
  /** Runs the project's tests in the milestone worktree rebased onto the target branch. */
  retest(worktree: Worktree, signal: AbortSignal): Promise<{ readonly passed: boolean; readonly summary: string }>;
}

const AUTO_PUSH = 'SELECT auto_push AS autoPush FROM project_settings WHERE id = 1';

const refuse = (reason: string) => ({ ok: false as const, reason });

/**
 * Lands milestone `milestoneId`'s branch on the target branch (`direct`) or opens one combined pull request for it
 * (`pull_request`). The rebase and re-test run outside the publication lock, as slice merges' do: the lock is held only to
 * confirm nothing changed meanwhile and to move the branches.
 */
export async function landMilestoneBranch(deps: MilestoneLandingDeps, milestoneId: string, mode: 'direct' | 'pull_request', signal: AbortSignal): Promise<MilestoneLanding> {
  signal.throwIfAborted();
  const { conn } = deps;
  const milestone = conn.prepare(MILESTONE).get(milestoneId) as unknown as MilestoneRow | undefined;
  if (!milestone?.branchName) return refuse('The milestone has no branch to land');
  const unfinished = (conn.prepare(UNFINISHED).get(milestoneId) as { n: number }).n;
  if (unfinished > 0) return refuse(`${unfinished} slice(s) of the milestone are still queued or active`);
  const branch = milestone.branchName;
  let remote: string | null = null;
  if (mode === 'pull_request') {
    const probe = await probeGitHub(deps.worktrees.project.repoDir, deps.run);
    if (!probe.canOpen) return refuse(probe.reason ?? 'GitHub is not available');
    const { repoDir, mainBranch } = deps.worktrees.project;
    remote = await fetchPullRequestBase(repoDir, deps.run, mainBranch);
    if (!remote) return refuse(`Could not fetch ${mainBranch} from origin`);
  }
  const held: Held = {};
  try {
    const prepared = await prepareLanding(deps, milestone, branch, remote, signal, held);
    if (!prepared.ok) return prepared;
    const published = await serializePublication(conn, async () => {
      const refused = await prepared.adopt() ?? await staleReason(deps, branch, prepared, signal);
      if (refused) return refuse(refused);
      return mode === 'pull_request' ? { ok: true as const, mode } : landDirect(deps, milestone, branch, prepared, signal);
    }, signal);
    if (!published.ok) return published;
    // The network is slow: neither push holds up the merges waiting on the lock.
    if (published.mode === 'pull_request') return await landAsPullRequest(deps, milestone, branch, prepared.basis.to);
    return { ...published, warning: await pushDirect(deps, milestone, branch, prepared.target) };
  } finally {
    await reattach(conn, held);
  }
}

/** The worktree a landing has detached to re-test in, until it is back on its branch. */
interface Held {
  worktree?: { readonly path: string; readonly branch: string };
}

/** Puts a worktree the landing still holds detached back on its branch, under the lock so no slice moves it mid-checkout. */
async function reattach(conn: SqlConnection, { worktree }: Held): Promise<void> {
  if (!worktree || !retesting.has(worktree.path)) return;
  await serializePublication(conn, async () => {
    try {
      await backToBranch(worktree.path, worktree.branch);
    } finally {
      retesting.delete(worktree.path);
    }
  });
}

type Prepared = Extract<Awaited<ReturnType<typeof prepareLanding>>, { ok: true }>;

async function staleReason({ conn, worktrees, now, run }: MilestoneLandingDeps, branch: string, prepared: Prepared, signal: AbortSignal) {
  const { basis, current } = prepared;
  const repo = worktrees.project.repoDir;
  if (prepared.remote) {
    const ref = `refs/heads/${prepared.target}`;
    const listed = await run('git', ['ls-remote', '--exit-code', 'origin', ref], repo);
    if (!listed.ok || listed.stdout.trim() !== `${prepared.remote}\t${ref}`) return `Could not confirm the checked origin/${prepared.target} before pushing`;
  }
  const [head, target] = await Promise.all([refOf(repo, `refs/heads/${branch}`), worktrees.mainHead()]);
  signal.throwIfAborted();
  if (target !== prepared.main) return `${prepared.target} moved to ${target.slice(0, 12)} while landing`;
  return head === basis.to && current() && conn.prepare('SELECT owners_rev FROM project_settings WHERE id = 1').get()?.['owners_rev'] === basis.ownerRev
    && new Date(now()).toISOString().slice(0, 10) === basis.utcDay ? null : STALE;
}

async function prepareLanding(
  deps: MilestoneLandingDeps, milestone: MilestoneRow, branch: string, remote: string | null, signal: AbortSignal, held: Held,
) {
  const { conn, worktrees } = deps;
  const repo = worktrees.project.repoDir;
  const target = worktrees.project.mainBranch;
  const expected = [target, milestone.id, branch, milestone.prNumber, milestone.prState, milestone.pushedSha] as const;
  const members = () => branchMembers(conn, milestone.id, branch);
  let snapshot = members();
  const current = () => isDeepStrictEqual(snapshot, members()) && conn.prepare(`SELECT 1 FROM milestones WHERE ${SAME_MILESTONE}`).get(...expected)
    && conn.prepare(UNFINISHED).get(milestone.id)?.n === 0;
  const main = await worktrees.mainHead();
  const saved = await refOf(repo, `refs/heads/${branch}`);
  // Restoring a missing ref creates it from main, which by itself proves nothing about the remaining work.
  const tip = saved ?? main;
  if ((!saved && (remote || !snapshot.length)) || (await slicesIn(snapshot, repo, tip)).length !== snapshot.length) {
    return refuse(`Cannot verify the remaining milestone commits on ${saved ? branch : target}`);
  }
  const worktree = (await ensureMilestoneBranch(conn, worktrees, milestone)).worktree;
  if (await refOf(repo, `refs/heads/${branch}`) !== tip || !current()) return refuse(STALE);
  const candidate = await guardCandidate(deps, worktree, branch, remote, main, tip, signal, held);
  if (!candidate.ok) return candidate;
  const { basis } = candidate;
  /** Under the lock: moves the branch to the tested rebase, if there was one; why it cannot, or null. */
  const adopt = async (): Promise<string | null> => {
    if (tip === basis.to) return null;
    // A slice may have landed on the branch while the retest ran: `-B` would overwrite its commits, so start again on them.
    const head = await revParse(repo, `refs/heads/${branch}`);
    if (await revParse(worktree.path, 'HEAD') !== basis.to) return STALE;
    if (head !== tip) return `${branch} moved to ${head.slice(0, 12)} while landing: the landing runs again on it`;
    // The rebase rewrote the slices' commits: record the new ones now, as the target may yet refuse them and a pull request land them instead.
    const landing = { from: main, to: basis.to, paths: await changedPaths(repo, main, basis.to) };
    if (!current()) return STALE;
    await runGit(worktree.path, ['reset', '--hard', '--quiet'], signal);
    await runGit(worktree.path, ['clean', '-fd', '--quiet'], signal);
    await runGit(worktree.path, ['checkout', '--quiet', '-B', branch], signal);
    retesting.delete(worktree.path);
    conn.transaction(() => retargetSlices(conn, milestone.id, branch, branch, landing, deps.now()));
    snapshot = members();
    return null;
  };
  return { ok: true as const, target, expected, current, basis, main, remote, adopt };
}

async function guardCandidate(deps: MilestoneLandingDeps, worktree: Worktree, branch: string,
  remote: string | null, main: string, tip: string, signal: AbortSignal, held: Held) {
  const inspect = (to: string) => checkGuardrails(deps.conn, worktree.path, {
    from: remote ?? main, to, materialized: true, signal, now: deps.now,
  });
  if (await isAncestor(worktree.path, main, tip) && (!remote || remote === main || await isAncestor(worktree.path, remote, tip))) {
    if (await revParse(worktree.path, 'HEAD') !== tip) return refuse(STALE);
    const guard = await inspect(tip);
    return guard.passed ? { ok: true as const, basis: guard.basis } : refuse(guard.summary);
  }
  if (remote) return refuse(`Update ${branch} with the latest ${deps.worktrees.project.mainBranch} before opening the pull request.`);
  // An interrupted rebase may have left the milestone checkout detached.
  if ((await currentBranch(worktree.path)) !== `refs/heads/${branch}`) await backToBranch(worktree.path, branch);
  held.worktree = { path: worktree.path, branch };
  return rebaseAndRetest(deps, worktree, branch, main, tip, signal, inspect);
}

async function landDirect(deps: MilestoneLandingDeps, milestone: MilestoneRow, branch: string,
  prepared: Prepared, signal: AbortSignal) {
  const { basis: { from: main, to: tip }, target, expected, current } = prepared;
  const { conn, worktrees } = deps;
  const repo = worktrees.project.repoDir;
  const stuck = await fastForwardBranch(repo, target, main, tip);
  if (stuck) return refuse(stuck);
  const paths = tip === main ? [] : await changedPaths(repo, main, tip);
  if (!(await isAncestor(repo, tip, `refs/heads/${target}`)) || await refOf(repo, `refs/heads/${branch}`) !== tip || !current()) return refuse(STALE);
  commitLandings(deps, new Set([milestone.id]), (events, at) => {
    if (!conn.prepare(CLEAR_BRANCH).run(...expected).changes) throw new Error(STALE);
    retargetSlices(conn, milestone.id, branch, target, tip === main ? null : { from: main, to: tip, paths }, at);
    conn.changed('milestones', milestone.id);
    events.record({ kind: 'milestone.landed', subject: milestone.id, occurrence: randomUUID(), occurredAt: at,
      schemaVersion: 1, payload: { target, from: main, to: tip } }, []);
    return { sliceIds: [], milestoneIds: [milestone.id] };
  });
  await reconcileTarget(conn, worktrees.project, signal);
  await removeLandedBranch(worktrees, milestone.id, branch, tip);
  return { ok: true as const, mode: 'direct' as const, from: main, to: tip, paths };
}

async function pushDirect(deps: MilestoneLandingDeps, milestone: MilestoneRow, branch: string, target: string): Promise<string> {
  const { conn, worktrees } = deps;
  const repo = worktrees.project.repoDir;
  const autoPush = (conn.prepare(AUTO_PUSH).get() as { autoPush: number }).autoPush === 1;
  if (!autoPush) return '';
  const { pushed, warning } = await pushIfConfigured(repo, target, deps.run);
  // Only once origin's target holds the work; an open pull request still needs its branch until the sync settles it.
  if (pushed !== null && milestone.pushedSha !== null && milestone.prState !== 'open') await dropPushedBranch(deps, milestone.id, branch, milestone.pushedSha);
  return warning;
}

/**
 * Rebases the milestone worktree onto `main` detached and tests it there, so the branch keeps its tested commits until the
 * rebased tree passes. The worktree stays detached: the landing moves the branch or reattaches it.
 */
async function rebaseAndRetest(
  deps: MilestoneLandingDeps, worktree: Worktree, branch: string, main: string, before: string, signal: AbortSignal,
  inspect: (tip: string) => ReturnType<typeof checkGuardrails>,
) {
  const target = deps.worktrees.project.mainBranch;
  retesting.add(worktree.path);
  await runGit(worktree.path, ['checkout', '--detach', '--quiet', before], signal);
  if (!(await gitTest(worktree.path, ['rebase', '--quiet', main], signal))) return refuse(`${branch} conflicts with ${target} at ${main.slice(0, 12)}`);
  const guard = await inspect(await revParse(worktree.path, 'HEAD'));
  if (!guard.passed) return refuse(guard.summary);
  // The worktree may predate its setup, or the rebase may have changed a lockfile.
  await deps.worktrees.prepareMilestoneWorktree(worktree, signal);
  const retest = await deps.retest({ ...worktree, baseCommit: main }, signal);
  if (!retest.passed) return refuse(`Tests failed after rebasing ${branch} onto ${target}: ${retest.summary}`);
  return { ok: true as const, basis: guard.basis };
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
  if (!mergeCommit || !isOid(mergeCommit)) return undefined;
  // Not yet fetched (the sync's fetch is best effort) or not on the local target: exit 1 or 128, never a failure here.
  if ((await gitStatus(repo, ['merge-base', '--is-ancestor', mergeCommit, `refs/heads/${target}`])).code !== 0) return undefined;
  const parent = await gitStatus(repo, ['rev-parse', '--verify', '--quiet', `${mergeCommit}^`]);
  if (parent.code !== 0) return null;
  const from = parent.output.trim();
  return { from, to: mergeCommit, paths: await changedPaths(repo, from, mergeCommit) };
}

/** Pushes the milestone branch and opens, or updates, the one pull request that lands all its slices. */
async function landAsPullRequest(deps: MilestoneLandingDeps, milestone: MilestoneRow, branch: string, tip: string): Promise<MilestoneLanding> {
  const { conn, worktrees, run } = deps;
  const repo = worktrees.project.repoDir;
  const target = worktrees.project.mainBranch;
  const expected = [target, milestone.id, branch, milestone.prNumber, milestone.prState] as const;
  const pushed = await pushBranch(repo, run, branch, tip, pushLeaseFor(milestone.pushedSha, milestone.prNumber));
  if (!pushed.ok) return refuse(`Could not push ${branch}: ${pushed.reason}`);
  if (!conn.transaction(() => conn.prepare(SET_PUSHED).run(...expected, milestone.pushedSha, tip).changes)) return refuse(STALE);
  const slices = conn.prepare(LANDED_SLICES).all(milestone.id, branch) as { id: string; title: string }[];
  const heading = milestone.code ? `${milestone.code}: ${milestone.title}` : milestone.title;
  const body = `${heading}\n\n${slices.map((slice) => `- ${slice.title} (${slice.id})`).join('\n')}`;
  const pr = await upsertPullRequest(repo, run, { head: branch, base: target, title: heading, body });
  if (!pr.ok) return refuse(`Could not open the pull request: ${pr.reason}`);
  const recorded = conn.transaction(() => {
    if (!conn.prepare(SET_PR).run(...expected, tip, pr.value.number, pr.value.url).changes) return false;
    conn.changed('milestones', milestone.id);
    return true;
  });
  if (!recorded) return refuse(STALE);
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

export type PrSync =
  | { readonly ok: true; readonly settled: number; readonly merged: MergedPullRequests; readonly waiting: readonly WaitingPullRequest[] }
  | { readonly ok: false; readonly reason: string };

type PrSyncDeps = Pick<MilestoneLandingDeps, 'conn' | 'worktrees' | 'run' | 'now' | 'onCommitted'> & { signal?: AbortSignal };

// Called under the publication lock. A count failure must never turn a committed landing into a retry.
export async function reconcileTarget(conn: SqlConnection, project: Worktrees['project'], signal?: AbortSignal): Promise<void> {
  const store = new OwnersStore(conn);
  const deadline = AbortSignal.timeout(60_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const rescan: Parameters<typeof reconcileOwners>[2] = async (target, rows, scanSignal) => {
      const counts = new Map(rows.map(row => [row.id, new Map(row.protectedPatterns.map(pattern => [pattern, 0]))]));
      await scanOutside(project.repoDir, target, rows, (row, site) => {
        const rules = counts.get(row.id)!;
        rules.set(site.pattern, rules.get(site.pattern)! + 1);
      }, scanSignal);
      return counts;
    };
    for (;;) {
      stop.throwIfAborted();
      const { pending, gap } = await reconcileOwners(store, project, rescan, stop);
      if (gap) console.warn('relay-engine: rescanned owner counts after unverifiable target history', gap);
      if (!pending) return;
    }
  } catch (error) {
    if (!signal?.aborted) console.warn('relay-engine: owner counts pending reconciliation', error);
  }
}

// Direct landings and all refresh sources share the same project writer.
const syncing = new WeakMap<SqlConnection, Promise<unknown>>();
export function serializePublication<T>(conn: SqlConnection, command: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const prior = syncing.get(conn);
  // A cancelled waiter can release its checkout immediately, but its slot must never run later
  // or let the next writer overtake the current one. Once started, await the actual write.
  const wait = prior && signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : signal;
  let cancel: (() => void) | undefined;
  const start = () => {
    if (cancel) wait?.removeEventListener('abort', cancel);
    wait?.throwIfAborted();
    return command();
  };
  const next = (prior ?? Promise.resolve()).then(start, start);
  syncing.set(conn, next);
  const done = next.finally(() => { if (syncing.get(conn) === next) syncing.delete(conn); });
  if (!prior || !wait) return done;
  return new Promise<T>((resolve, reject) => {
    cancel = () => reject(wait.reason);
    if (wait.aborted) cancel();
    else wait.addEventListener('abort', cancel, { once: true });
    done.then(resolve, reject);
  });
}

/**
 * Settles the open pull requests (see `settleOpenPrs`), one sync at a time. `alwaysFastForward`: also brings the local
 * target up to origin's when nothing merged just now, so an earlier fast-forward that was blocked or offline is retried.
 */
export function syncOpenPrStates(deps: PrSyncDeps, alwaysFastForward = false): Promise<PrSync> {
  return serializePublication(deps.conn, () => settleOpenPrs(deps, alwaysFastForward), deps.signal)
    .catch((error: unknown) => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }));
}

interface Tracked {
  owner: 'slice' | 'milestone';
  id: string;
  number: number;
  pushedSha: string | null;
  branch: string | null;
  milestoneId: string | null;
  landed: string | null;
}

interface Settlement {
  number: number;
  owners: Tracked[];
  state: 'merged' | 'closed';
  landing: LandingRange | null;
  branches: Map<string, Awaited<ReturnType<typeof mergedBranch>>>;
  commit: string | null;
}

/** Collect Git proof outside the write. Independent PRs can settle while another waits for a fetch. */
async function settleOpenPrs(deps: PrSyncDeps, alwaysFastForward: boolean): Promise<PrSync> {
  const { conn, worktrees, run } = deps;
  const tracked = conn.prepare(OPEN_PRS).all() as unknown as Tracked[];
  const repo = worktrees.project.repoDir;
  const target = worktrees.project.mainBranch;
  const groups = groupOwners(tracked);
  const listed = tracked.length ? await listPullRequestsForSync(repo, run, [...groups.keys()])
    : { ok: true as const, value: { pulls: [], unresolved: [] } };
  if (!listed.ok) return listed;
  const pulls = new Map(listed.value.pulls.map(pull => [pull.number, pull]));
  const needsTarget = tracked.some(row => pulls.get(row.number)?.state === 'merged');
  const sync = alwaysFastForward || needsTarget ? await syncTargetBranch(repo, run, target) : null;
  const { changes, waiting } = await verifyPulls(deps, target, groups, pulls, sync);
  waiting.push(...unresolvedOf(tracked, listed.value.unresolved));
  if (!changes.length && !waiting.length && sync?.stuck) return { ok: false, reason: sync.stuck };
  const result = await settleVerified(deps, target, changes, waiting);
  if (sync?.stuck === null || result.merged.sliceIds.length + result.merged.milestoneIds.length > 0) {
    await reconcileTarget(conn, worktrees.project, deps.signal);
  }
  return result;
}

type SyncPull = Extract<Awaited<ReturnType<typeof listPullRequestsForSync>>, { ok: true }>['value']['pulls'][number];

async function verifyPulls(
  deps: PrSyncDeps, target: string, groups: Map<number, Tracked[]>, pulls: Map<number, SyncPull>, sync: TargetSync | null,
) {
  const waiting: WaitingPullRequest[] = [];
  const changes: Settlement[] = [];
  for (const [number, owners] of groups) {
    const pull = pulls.get(number);
    if (!pull || pull.state === 'open') continue;
    if (pull.state === 'closed') {
      changes.push({ number, owners, state: pull.state, landing: null, branches: new Map(), commit: null });
      continue;
    }
    const proof = await verifyMerge(deps, target, pull, owners, sync);
    if (typeof proof === 'string') {
      for (const row of owners) waiting.push(stillWaiting(row, proof));
    } else changes.push(proof);
  }
  return { changes, waiting };
}

async function verifyMerge(
  deps: PrSyncDeps, target: string, pull: SyncPull, owners: Tracked[], sync: TargetSync | null,
): Promise<Settlement | string> {
  const repo = deps.worktrees.project.repoDir;
  if (pull.base !== target || owners.some(row => row.branch !== null && pull.head !== row.branch)) {
    return 'its base or head branch changed';
  }
  const landing = await mergedRange(repo, target, pull.mergeCommit);
  if (landing === undefined) {
    return `local ${target} does not hold its merge commit yet${sync?.stuck ? `. ${sync.stuck}` : ''}`;
  }
  const head = pull.headCommit;
  if (!head || !isOid(head) || !(await holdsPullHead(repo, deps.run, pull.number, head))) {
    return 'the commits it merged could not be fetched';
  }
  const branches = await verifyOwners(deps.conn, repo, owners, head);
  if (!branches) return 'its head does not contain the pushed slice';
  return { number: pull.number, owners, state: 'merged', landing, branches, commit: pull.mergeCommit };
}

// A milestone may have moved on since this PR merged. A slice must be included in full.
async function verifyOwners(conn: SqlConnection, repo: string, owners: Tracked[], head: string): Promise<Settlement['branches'] | null> {
  const branches: Settlement['branches'] = new Map();
  for (const row of owners) {
    if (row.owner === 'slice' && row.pushedSha !== null && !(await containsCommit(repo, row.pushedSha, head))) return null;
    if (row.owner === 'milestone' && row.branch) branches.set(row.id, await mergedBranch(conn, repo, row.id, row.branch, head));
  }
  return branches;
}

function groupOwners(rows: Tracked[]): Map<number, Tracked[]> {
  const groups = new Map<number, Tracked[]>();
  for (const row of rows) {
    const group = groups.get(row.number);
    if (group) group.push(row);
    else groups.set(row.number, [row]);
  }
  return groups;
}

interface BranchCleanup {
  id: string;
  name: string;
  tip: string;
}

function settleOwner(conn: SqlConnection, target: string, at: number, row: Tracked, change: Settlement): BranchCleanup | undefined {
  const { state, landing, branches } = change;
  if (row.owner === 'slice') {
    const updated = conn.prepare(SET_SLICE_PR_STATE).run(target, row.id, row.branch, row.number, row.pushedSha, row.milestoneId, state, row.landed);
    if (!updated.changes) throw new Error(STALE);
    if (landing) writeLanded(conn, at, { sliceId: row.id, ...landing });
    conn.changed('slices', row.id);
    return;
  }
  const branch = branches.get(row.id);
  const updated = conn.prepare(SET_MILESTONE_PR_STATE).run(target, row.id, row.branch, row.number, 'open', row.pushedSha, state,
    branch?.only === null ? null : row.branch);
  if (!updated.changes) throw new Error(STALE);
  if (branch) retargetSlices(conn, row.id, branch.name, target, landing, at, branch.only);
  conn.changed('milestones', row.id);
  if (branch && !branch.only && branch.tip) return { id: row.id, name: branch.name, tip: branch.tip };
}

async function settleVerified(
  deps: PrSyncDeps, target: string, changes: Settlement[], waiting: WaitingPullRequest[],
): Promise<Extract<PrSync, { ok: true }>> {
  const { conn, worktrees } = deps;
  const merged: { sliceIds: string[]; milestoneIds: string[] } = { sliceIds: [], milestoneIds: [] };
  if (!changes.length) return { ok: true, settled: 0, merged, waiting };
  const candidates = new Set(changes.flatMap(({ owners, state }) => state === 'merged'
    ? owners.flatMap(row => row.milestoneId ? [row.milestoneId] : []) : []));
  const cleanup: BranchCleanup[] = [];
  let settled = 0;
  commitLandings(deps, candidates, (events, at) => {
    // A fix and its original owner share one transition. Recheck the whole group under the write lock.
    const live = groupOwners(conn.prepare(OPEN_PRS).all() as unknown as Tracked[]);
    const sameTarget = conn.prepare(`SELECT 1 WHERE ${TARGET_MATCH}`).get(target);
    for (const change of changes) {
      const { number, owners, state, branches, commit } = change;
      if (!sameTarget || !isDeepStrictEqual(owners, live.get(number)) || [...branches.values()].some(branch => !branch.current())) {
        for (const row of owners) waiting.push({ id: row.id, reason: `Pull request #${number} or its target changed during refresh` });
        continue;
      }
      for (const row of owners) {
        const landed = settleOwner(conn, target, at, row, change);
        if (landed) cleanup.push(landed);
        if (state === 'merged') {
          const ids = row.owner === 'slice' ? merged.sliceIds : merged.milestoneIds;
          ids.push(row.id);
        }
        settled++;
      }
      events.record({ kind: state === 'merged' ? 'pr.merged' : 'pr.closed', subject: String(number), occurrence: randomUUID(),
        occurredAt: at, schemaVersion: 1, payload: { target, commit } }, []);
    }
    return merged;
  });
  for (const { id, name, tip } of cleanup) await removeLandedBranch(worktrees, id, name, tip);
  return { ok: true, settled, merged, waiting };
}

const isOid = (value: string): boolean => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value);

function branchMembers(conn: SqlConnection, id: string, name: string) {
  return conn.prepare(SLICES_ON_BRANCH).all(id, name) as { id: string; landedTo: string | null }[];
}

// A squash leaves the branch off the target's history. Compare it with the verified PR head instead.
async function mergedBranch(conn: SqlConnection, repo: string, id: string, name: string, head: string) {
  const members = () => branchMembers(conn, id, name);
  const before = members();
  const tip = await refOf(repo, `refs/heads/${name}`);
  const only = tip && await isAncestor(repo, tip, head) ? null : await slicesIn(before, repo, head);
  // A new slice or a rewritten range invalidates the proof, even if the PR number still matches.
  const current = () => isDeepStrictEqual(before, members());
  // Recovery from an older interrupted cleanup can leave no ref. Require proof for every remaining member.
  return { name, tip, only: tip === null && only?.length === before.length ? null : only, current };
}

/** A stale observation or rolled-back settlement must never delete a branch. */
async function removeLandedBranch(worktrees: Worktrees, id: string, branch: string, tip: string): Promise<void> {
  try {
    await runGit(worktrees.project.repoDir, ['update-ref', '-d', `refs/heads/${branch}`, tip]);
    await worktrees.removeMilestoneWorktree(id);
  } catch (error) {
    console.warn('relay-engine: could not clean up landed milestone branch', branch, error);
  }
}

const stillWaiting = ({ id, number }: { readonly id: string; readonly number: number }, why: string): WaitingPullRequest =>
  ({ id, reason: `Pull request #${number} is merged on GitHub, but ${why}` });

/** The tracked rows whose pull request could not be looked up: each stays open, and says why, as it may have merged. */
const unresolvedOf = (
  rows: readonly { readonly id: string; readonly number: number }[], unresolved: readonly { readonly number: number; readonly reason: string }[],
): WaitingPullRequest[] => unresolved.flatMap(({ number, reason }) =>
  rows.filter((row) => row.number === number).map(({ id }) => ({ id, reason: `Pull request #${number} could not be looked up on GitHub: ${reason}` })));

/** Whether `head`, a pull request's last commit, is in the repository, fetched from GitHub if it was pushed from elsewhere. */
async function holdsPullHead(repo: string, run: RunCommand, number: number, head: string): Promise<boolean> {
  const held = async (): Promise<boolean> => (await gitStatus(repo, ['cat-file', '-e', `${head}^{commit}`])).code === 0;
  if (await held()) return true;
  return (await run('git', ['fetch', 'origin', `refs/pull/${number}/head`], repo)).ok && held();
}

// A rewritten and pruned commit returns 128. It leaves only its own PR waiting.
async function containsCommit(repo: string, commit: string, head: string): Promise<boolean> {
  return isOid(commit) && (commit === head || (await gitStatus(repo, ['merge-base', '--is-ancestor', commit, head])).code === 0);
}

/** The slices on milestone branch `branch` whose commits `head` holds; one whose commits are unknown is left out, so it is never taken for landed. */
async function slicesIn(members: { id: string; landedTo: string | null }[], repo: string, head: string): Promise<string[]> {
  const inside: string[] = [];
  for (const { id, landedTo } of members) {
    if (landedTo !== null && await containsCommit(repo, landedTo, head)) inside.push(id);
  }
  return inside;
}
