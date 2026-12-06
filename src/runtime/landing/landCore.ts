import * as nodePath from 'node:path';
import type { Run } from '../../shared/contracts/orchestration';
import type { Worktree } from '../../shared/contracts/worktrees';
import { numberOf } from '../../shared/sliceTag';
import { fitMessage, subjectOf, typeOf } from '../core/commitMessage';
import type { Worktrees } from '../worktrees/Worktrees';
import type { RuntimeHost } from '../runtimeHost';
import type { LandResult } from '../runtimeTypes';
import { landFromRemote, landPipeline } from './landPipeline';

export async function landNow(rt: RuntimeHost, runId: string): Promise<LandResult> {
  const run = rt.orchestration.getRun(runId);
  const worktree = run?.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined;
  if (!run || !rt.worktrees || !worktree || worktree.state !== 'ready') {
    return { state: 'nothing', files: [], text: '' };
  }
  // (a slice of the pipeline is committed under its own title, not under the words its job was started with)
  const title = rt.pipeline.titleOf(runId) ?? run.objective.split('\n')[0].slice(0, 120);
  // Its pull request was merged on the remote: the folder is brought up to date from there, and nothing is merged here
  const put = rt.pullRequests.of(runId);
  if (put?.state === 'merged') {
    return landFromRemote(rt, run, worktree, title, put.mergeCommit);
  }
  // (its slice is the pipeline's: `owns`, which holds after a retry too, where `ownsRun` reads only the go since)
  const record = rt.sliceRecords.ofRun(runId);
  if (record && rt.pipeline.owns(record.id)) {
    return landCore(rt, run, worktree);
  }
  return { state: 'blocked', files: [], text: 'Only work built through the pipeline is merged, and this job is not one of its slices.' };
}

/**
 * A build's copy made self-contained from the project's recipe (the new core, rule 4). An install that fails in it
 * is the recipe's fault: the copy is not handed to a builder, and the baseline is run again, which says so. Unless
 * the baseline is failing already: the only slice that builds then is the one made to put it right, and it gets
 * its copy as it is.
 */
export async function prepareCopy(rt: RuntimeHost, repoRoot: string, copy: string, checkoutMs?: number): Promise<{ missing: string } | undefined> {
  const failed = await rt.newCore.prepare(repoRoot, copy, undefined, checkoutMs);
  if (!failed || !rt.newCore.passing(repoRoot)) {
    return undefined;
  }
  void rt.newCore.runBaseline(repoRoot).catch(() => undefined);
  return failed;
}

/**
 * Merges a job's work into a project on the new core (docs/plans/relay-core.md, rule 1). The merge itself is
 * `NewCore.merge`: worked out and tested in a merge copy, then the folder moved forward in one step, with what
 * was changed in it outside Relay committed first. What is done here is who is asked when it does not go through:
 *
 * - a clash goes to the slice's builder, in ITS copy: the copy is brought up to date on main with the clash left
 *   marked, the builder settles it (`settleClash`), and the merge is worked out again;
 * - tests that fail on the merged result go to the builder with the output, in its copy brought up to date first
 *   (`repair`), `FIX_TRIES` times;
 * - never to the owner, and never anything about the folder: the owner is told afterwards what was done there.
 */
/**
 * The top of a slice's one commit, in its copy: a Conventional Commit subject from what the slice is (`typeOf`) and
 * its title, held to the project's own rule for commit messages and reshaped once when refused (`fitMessage`).
 * Refused twice, it is committed all the same and the slice's list says so: a commit is never stopped by its
 * message, and nobody is asked. Worked out once for a job.
 */
export async function sliceSubject(rt: RuntimeHost, run: Run, worktree: Worktree, title: string): Promise<string> {
  const key = `${run.id}\0${title}`;
  const known = rt.subjects.get(key);
  if (known) {
    return known;
  }
  const plan = run.specPath ? rt.slicePlanOf?.(worktree.repoRoot, run.specPath) : undefined;
  const files = [...rt.fileChanges.reasons(run.id).keys()];
  const fitted = await fitMessage(rt.gitRunner, worktree.path, { type: typeOf({ title, reverts: !!plan?.reverts, follows: !!plan?.follows, files }), title, files }).catch(() => ({ message: subjectOf('feat', title), refused: undefined }));
  if (fitted.refused) {
    rt.pipeline.mergeNoted(run.id, `the project's own rule for commit messages refused "${fitted.message.split('\n')[0]}" and Relay's second wording of it (${fitted.refused}): it is committed with that message all the same`);
    rt.core.log.info('commit.rule_refused', { runId: run.id });
  }
  rt.subjects.set(key, fitted.message);
  return fitted.message;
}

/**
 * What was merged into main since a commit (a slice's copy started there): how many commits, and which of them are
 * slices of the project, by their numbers, oldest first. With files, only the commits that changed them.
 */
export async function mergedSince(rt: RuntimeHost, project: string, base: string, files: string[] = []): Promise<{ commits: number; slices: { tag: string; title: string; commit: string; at: number | null }[] } | undefined> {
  const main = await rt.newCore.mainOf(project);
  if (!main || !base) {
    return undefined;
  }
  const listed = await rt.gitRunner.run(project, ['rev-list', `${base}..${main}`, ...(files.length ? ['--', ...files] : [])]);
  if (listed.code !== 0) {
    return undefined;
  }
  const commits = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const slices = rt.sliceRecords
    .list(project)
    .filter((record) => !!record.mergeCommit && commits.some((commit) => commit.startsWith(record.mergeCommit as string)))
    .sort((a, b) => (a.mergedAt ?? 0) - (b.mergedAt ?? 0))
    .map((record) => {
      const file = nodePath.posix.basename(record.specPath);
      return { tag: numberOf({ specFile: file, specPath: record.specPath }, 0), title: rt.milestones.forSpec(project, record.specPath)?.titles?.[record.specPath] ?? file.replace(/\.md$/i, ''), commit: record.mergeCommit as string, at: record.mergedAt };
    });
  return { commits: commits.length, slices };
}

export async function landCore(rt: RuntimeHost, run: Run, worktree: Worktree): Promise<LandResult> {
  const runId = run.id;
  const title = rt.pipeline.titleOf(runId) ?? run.objective.split('\n')[0].slice(0, 120);
  const head = await sliceSubject(rt, run, worktree, title);
  const message = () => ((body) => (body ? `${head}\n\n${body}` : head))(rt.fileChanges.commitBody(runId));
  const committed = await (rt.worktrees as Worktrees).commit(worktree.id, message());
  if (!committed.ok) {
    return { state: 'blocked', files: [], text: `Its work could not be committed in its own copy (${committed.detail}).` };
  }
  // A slice of the pipeline never holds the merge lock while an agent works (docs/plans/relay-core.md, rules 3 and 6):
  // the merge here is Relay's code only. A merged result that fails its tests twice, or a clash that needs its
  // builder, gives the lock back at once, and the slice goes back to Building in its own copy (`Pipeline.giveWay`)
  return landPipeline(rt, run, worktree, message);
}

/**
 * Going into the project itself, where the product runs from: the owner's data is backed up first. What a backup
 * that could not be taken means is decided in one place, `ProductRuns.backupBeforeMerge`: held and tried again while
 * the product runs, a few times; never for a product that is not running; never for ever. What was not backed up is
 * said in the slice's list. A sentence stops the merge.
 */
export async function backupBeforeMove(rt: RuntimeHost, runId: string, project: string, title: string): Promise<string | null> {
  const key = `backupTries:${runId}`;
  const tries = Number(rt.projectState.get(key) ?? 0);
  const backed = await rt.product.backupBeforeMerge(project, title, tries);
  if (backed && 'hold' in backed) {
    rt.projectState.set(key, tries + 1);
    // (one sentence ending in a full stop; what Relay will do is the hold's own `will`, said once)
    return `${backed.hold.replace(/[.\s]*$/, '.')} So it was not merged.`;
  }
  if (tries) {
    rt.projectState.set(key, undefined);
  }
  if (backed && 'id' in backed) {
    // (its id on the slice's event list: what Revert offers to put back)
    rt.pipeline.backedUp(runId, backed);
  } else if (backed) {
    rt.pipeline.mergeNoted(runId, backed.note);
  }
  return null;
}
