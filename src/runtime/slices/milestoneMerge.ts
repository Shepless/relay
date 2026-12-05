import type { Failure } from '../../shared/contracts/slices';
import type { MilestoneRecord, MilestonesHost } from './milestonesTypes';

/** How many times an agent is asked to fix failing tests on a whole milestone before the owner is. */
const FIX_TRIES = 2;

export function merge(milestones: MilestonesHost, record: MilestoneRecord, again = false): Promise<void> {
  return milestones.deps.inLine ? milestones.deps.inLine(() => mergeNow(milestones, record, again)) : mergeNow(milestones, record, again);
}

export async function mergeNow(milestones: MilestonesHost, record: MilestoneRecord, again = false): Promise<void> {
  const { git, log } = milestones.deps;
  const worktrees = milestones.deps.worktrees();
  const worktree = record.worktreeId ? worktrees?.get(record.worktreeId) : undefined;
  if (!worktrees || !worktree || worktree.state !== 'ready') {
    return milestones.set(record, 'failed', 'its worktree was removed before it was merged');
  }
  milestones.set(record, 'merging', null);
  log.info('milestone.merging', { key: record.key });
  // Into the branch it was cut from, and only that one
  const checkedOut = (await git.run(worktree.repoRoot, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
  if (record.baseBranch && checkedOut !== record.baseBranch) {
    return milestones.set(record, 'failed', `your project has ${checkedOut || 'no branch'} checked out; this milestone is merged into ${record.baseBranch}: switch back to it`);
  }
  // Brought up to date with that branch first, in the milestone's own worktree: a clash stops it there
  const synced = await worktrees.sync(worktree.id);
  if (!synced.ok) {
    return milestones.set(record, 'failed', synced.detail);
  }
  const slices = milestones.deps.roadmap(record.project)?.find((milestone) => milestone.key === record.key)?.slices ?? [];
  const runId = slices.map((specPath) => milestones.deps.slices().get(record.project, specPath)?.runId).filter((id): id is string => !!id).at(-1);
  // A clash with that branch is settled by an agent, in the milestone's worktree; one that cannot be stops it, named
  if (synced.value.clash.length && !(runId && (await milestones.deps.settle({ title: record.title, worktreeId: worktree.id, runId, files: synced.value.clash })))) {
    return milestones.set(record, 'failed', `it clashes with ${record.baseBranch ?? 'your branch'} in ${synced.value.clash.slice(0, 3).join(', ')}${synced.value.clash.length > 3 ? ` and ${synced.value.clash.length - 3} more` : ''}`);
  }
  // Tested as it will go in (the tests are run for the job of one of its slices, which the user has already allowed)
  if (runId) {
    // The tests fail: an agent finds out why and fixes it here, in the milestone's own folder, and they are run
    // again. The owner is asked only when that did not work, and is then told what was found and tried
    const tried: { agent: string; said: string }[] = [];
    let checked = await milestones.deps.check({ runId, cwd: worktree.path, project: worktree.repoRoot });
    for (let n = 0; checked.kind === 'ran' && checked.check.state !== 'passed' && n < FIX_TRIES && milestones.deps.repair; n++) {
      log.info('milestone.repairing', { key: record.key, try: n + 1 });
      const fixed = await milestones.deps.repair({ title: record.title, worktreeId: worktree.id, runId, command: checked.check.command, output: checked.tail }).catch(() => null);
      if (!fixed) {
        break;
      }
      tried.push(fixed);
      await worktrees.commit(worktree.id, `Fix the tests on the whole milestone: ${record.title}`);
      checked = await milestones.deps.check({ runId, cwd: worktree.path, project: worktree.repoRoot });
    }
    // (Relay is quitting: a question cancelled or a run cut off by the quit is no verdict. It stays merging, and is
    // merged when Relay next starts)
    if (milestones.stopped) {
      return;
    }
    if (checked.kind === 'refused') {
      return milestones.set(record, 'failed', 'the tests were not allowed to run on the whole milestone');
    }
    if (checked.kind === 'ran' && checked.check.state !== 'passed') {
      return milestones.set(record, 'failed', `the tests fail on the whole milestone (${checked.check.command})`, { output: checked.tail.slice(-4000), tried });
    }
  }
  const blocking = (detail: string) => /^in the way: (.+?)\. /.exec(detail);
  const unsafe = await milestones.deps.beforeMerge?.(record.project, record.title);
  if (unsafe) {
    return milestones.set(record, 'failed', `${unsafe.replace(/\.$/, '')}, so it was not merged`);
  }
  const merged = await worktrees.merge(worktree.id, `Milestone: ${record.title}`, { strict: true });
  // Only Relay's own folder in the way (left uncommitted in the project a moment ago): it is kept committed, as it
  // is, and the merge is gone through again from the top. The owner is not asked about Relay's files
  const own = merged.ok ? [] : (blocking(merged.detail)?.[1].split(', ') ?? []);
  if (!again && own.length && own.every((file) => file.replace(/\\/g, '/').startsWith('.relay/')) && (await worktrees.keepRelay(worktree.repoRoot).catch(() => false))) {
    // (again in the turn it already has in the line: through the line it would wait behind itself for ever)
    return mergeNow(milestones, record, true);
  }
  // The project moved on between bringing it into the milestone and merging (a commit made meanwhile): once more from the top
  if (!merged.ok && !again && !blocking(merged.detail) && /did not apply cleanly/.test(merged.detail)) {
    // (again in the turn it already has in the line: through the line it would wait behind itself for ever)
    return mergeNow(milestones, record, true);
  }
  if (!merged.ok) {
    const inWay = blocking(merged.detail);
    return milestones.set(record, 'failed', inWay ? `commit first: your uncommitted changes to ${inWay[1]} are in the way` : merged.detail.replace(/\.$/, ''));
  }
  milestones.deps.core.run('UPDATE milestones SET merge_commit = ?, merged_at = ?, worktree_id = NULL WHERE id = ?', merged.value.commit ?? null, milestones.deps.core.clock.now(), record.id);
  // (its own worktree and branch go first, so "done" also means nothing of it is left behind. Its work is merged:
  // what else is in the folder is a trial run's copy of the owner's content, which goes with it)
  await milestones.deps.retiring?.(record.project, record.key).catch(() => undefined);
  await worktrees.remove(worktree.id, { byItself: true, discard: true }).catch(() => undefined);
  milestones.set(record, 'done', null);
  // (given more slices later, it is opened again and merged again when they are done)
  milestones.tried.delete(record.id);
  log.info('milestone.merged', { key: record.key, merged: merged.value.merged });
}

/**
 * What a milestone's failure carries for the owner: who can settle it, the output of what failed, what an agent
 * tried, and what trying again runs. Null when it has not failed.
 */
export function failureOf(record: MilestoneRecord): Failure | null {
  if (record.state !== 'failed') {
    return null;
  }
  const reason = record.reason ?? '';
  let detail: { output?: string; tried?: Failure['tried'] } = {};
  try {
    detail = JSON.parse((record as MilestoneRecord & { detailJson?: string | null }).detailJson ?? '{}') as typeof detail;
  } catch {
    detail = {};
  }
  const into = record.baseBranch ?? 'your branch';
  const owner = /checked out; this milestone is merged into/.test(reason) ? ('switch' as const) : /^commit first\b/.test(reason) ? ('commit' as const) : /^the tests were not allowed/.test(reason) ? ('allow' as const) : null;
  return {
    owner,
    branch: owner === 'switch' ? record.baseBranch : null,
    again: `Trying again brings the milestone up to date with ${into}, runs the tests on all of it, and merges it. Nothing is built again.`,
    output: detail.output ?? null,
    tried: detail.tried ?? [],
  };
}
