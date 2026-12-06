import { createHash } from 'node:crypto';
import type { Run } from '../../shared/contracts/orchestration';
import type { Worktree } from '../../shared/contracts/worktrees';
import { flakyNote } from '../core/sliceLog';
import { moveToRemote, type UpToDate } from '../core/update';
import { remoteOf } from '../release/recipe';
import type { Worktrees } from '../worktrees/Worktrees';
import type { RuntimeHost } from '../runtimeHost';
import type { LandResult } from '../runtimeTypes';
import { backupBeforeMove, mergedSince, sliceSubject } from './landCore';
import { builderOf } from './settle';

/**
 * The merge of a slice of the pipeline, under the merge lock, as Relay's code only (docs/plans/relay-core.md, rules
 * 3 and 6): main brought in and the slice squashed onto it in the merge copy, the merged result tested, the folder
 * fast-forwarded (`NewCore.merge`). No agent is started here, so the lock is never held while one works:
 *
 * - **The merged result's tests**, run in a test slot (`Pipeline.inTestSlot`), that fail once are run once more on
 *   the same tree (the one flaky rule, `flakyNote`): it is a different tree from the slice's own passing run, and a
 *   failure there is often another heavy run on the same cores. Passing then, it is merged, with a note naming the
 *   flaky tests. Failing again, it gives way: `gaveWay: 'tests'`.
 * - **A clash** gives way too (`gaveWay: 'clash'`): its builder settles it in its own copy, with the lock given back.
 * - Either way the lock is given back at once, the next approved slice merges straight away, and the pipeline sends
 *   this one back to Building (`Pipeline.giveWay`). Passing its tests again, it joins the back of the queue.
 * - Each of the merge's own steps is in the slice's list with how long it took (`merge_step`).
 */
export async function landPipeline(rt: RuntimeHost, run: Run, worktree: Worktree, message: () => string): Promise<LandResult> {
  const worktrees = rt.worktrees as Worktrees;
  const runId = run.id;
  const project = worktree.repoRoot;
  const title = rt.pipeline.titleOf(runId) ?? run.objective.split('\n')[0].slice(0, 120);
  const builder = builderOf(rt, runId);
  // Main moved on since its copy started: which slices were merged since, said in its list as the merge begins
  const base = rt.pipeline.baseOf(runId) || worktree.baseCommit;
  const since = await mergedSince(rt, project, base);
  if (since?.commits) {
    rt.pipeline.mergeLogged(runId, 'merge', { step: 'behind', base, commits: since.commits, slices: since.slices });
  }
  const ran = async (copy: string, rerun: boolean) => {
    // (said as the tests begin on the merged result, so its "Now:" line says it while they run)
    const command = rt.newCore.testCommand(project);
    rt.pipeline.mergeLogged(runId, 'merge', { step: 'testing', ...(command && command !== 'none' ? { command } : {}) });
    const checked = await rt.pipeline.inTestSlot(runId, () => rt.checks.run({ runId, cwd: copy, askSessionId: run.coordinatorSessionId, project, find: false }));
    // (what was run on the merged result is in the slice's own list: its Activity says it, under Merged)
    if (checked.kind === 'ran') {
      const check = checked.check;
      rt.pipeline.mergeTested(runId, { command: check.command, exit: check.exitCode ?? null, stamp: check.treeStamp ?? '', passed: check.passCount, failed: check.failCount, ...(rerun ? { rerun: true } : {}), ...(check.state === 'not_started' ? { cannotStart: true } : {}), ...(check.state === 'passed' ? {} : { tail: checked.report.slice(-4000), ...(checked.failures.length ? { failures: checked.failures.slice(0, 50) } : {}), ...(checked.output ? { output: checked.output } : {}) }) });
    }
    return checked;
  };
  let stepAt = Date.now();
  const STEPS = { tidied: 'tidied', merged_in_copy: 'combined', tested: 'tested', moved: 'moved' } as const;
  const preTested = rt.pipeline.preTestedOf(runId);
  const result = await rt.newCore.merge({
    project,
    branch: worktree.branch,
    message: message(),
    runId,
    preTested,
    at: (step) => {
      if (step in STEPS) {
        rt.pipeline.mergeStep(runId, STEPS[step as keyof typeof STEPS], Date.now() - stepAt);
        stepAt = Date.now();
      }
    },
    test: async (copy) => {
      let checked = await ran(copy, false);
      if (checked.kind === 'ran' && checked.check.state !== 'passed' && checked.check.state !== 'not_started') {
        // (failed once on the merged result: run once more on exactly the same tree before anyone is called)
        const first = checked;
        checked = await ran(copy, true);
        if (checked.kind === 'ran' && checked.check.state === 'passed') {
          rt.pipeline.mergeNoted(runId, flakyNote(first.failures, true));
        }
      }
      if (checked.kind === 'ran' && checked.check.state === 'not_started') {
        // (the command cannot even start in a fresh copy: the recipe's fault, not the slice's. The baseline is run again, and says so)
        void rt.newCore.runBaseline(project).catch(() => undefined);
        return { ok: false, recipe: `The project's tests could not be run on the merged result: \`${checked.check.command}\` could not start in a fresh copy. The slice's work is kept; it is merged once the project's tests run again.` };
      }
      if (checked.kind === 'ran' && checked.check.state !== 'passed') {
        return { ok: false, output: checked.tail, command: checked.check.command };
      }
      if (checked.kind === 'refused') {
        return { ok: false, recipe: 'The tests were not allowed to run on the merged result.' };
      }
      return { ok: true };
    },
    beforeMove: () => backupBeforeMove(rt, runId, project, title),
  });
  if (result.state === 'merged' || result.state === 'nothing') {
    // (its copy holds exactly what was merged: nothing else is thrown away with it)
    const tip = await rt.gitRunner.run(worktree.path, ['status', '--porcelain']);
    if (result.state === 'merged' && tip.code === 0 && !tip.stdout.trim()) {
      await worktrees.remove(worktree.id, { discard: true }).catch(() => undefined);
      await rt.newCore.forget(project, worktree.branch).catch(() => undefined);
    } else {
      await worktrees.remove(worktree.id).catch(() => undefined);
    }
    rt.core.log.info('run.landed', { runId, merged: result.state === 'merged', core: true });
    return result.state === 'merged' ? { state: 'added', files: result.files, text: '', commit: result.commit.slice(0, 7), into: (await rt.newCore.mainOf(project)) ?? '' } : { state: 'nothing', files: [], text: '' };
  }
  if (result.state === 'blocked') {
    return { state: 'blocked', files: [], text: result.text };
  }
  // Its builder works on it in its own copy, with the lock given back; with no builder on record, it is said as it is
  const gaveWay = builder ? (result.state === 'clash' ? ('clash' as const) : ('tests' as const)) : undefined;
  if (result.state === 'clash') {
    // (the clash is in its list as it is found, with the slices merged since that changed the same files; its builder
    // settles it in its own copy, after it gave way)
    const touched = await mergedSince(rt, project, base, result.files);
    rt.pipeline.mergeLogged(runId, 'merge', { step: 'clash', files: result.files, ...(touched?.slices.length ? { with: touched.slices.map((slice) => slice.tag) } : {}) });
    return { state: 'clash', files: result.files, text: `It changes ${result.files.length === 1 ? 'a file' : 'files'} that other work added to the project has also changed.`, ...(gaveWay ? { gaveWay } : {}) };
  }
  return { state: 'tests_failed', files: [], text: result.output.slice(-2000), ...(gaveWay ? { gaveWay } : {}) };
}

/**
 * The merge step of a slice of the new core's pipeline (`Pipeline.merging`): merged by `land`; or, in a project
 * that opens pull requests instead, its work is committed in its copy and put up as one, once. What the pipeline is
 * told: `pr_open` while it is open, `pr_closed` when it was closed without being merged, the merge's own result
 * once it was merged on the remote (`landFromRemote`), and `blocked` with why when it could not be put up.
 */
export async function landOrPutUp(rt: RuntimeHost, runId: string): Promise<LandResult | { state: 'pr_open' | 'pr_closed'; files: string[]; text: string; number: number | null; url: string | null }> {
  const record = rt.sliceRecords.ofRun(runId);
  let put = rt.pullRequests.of(runId);
  if (!put && record && rt.pullRequestMode(record.project)) {
    const run = rt.orchestration.getRun(runId);
    const worktree = run?.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined;
    if (!run || !rt.worktrees || !worktree || worktree.state !== 'ready') {
      return { state: 'blocked', files: [], text: 'Its copy of the project is not there to put up as a pull request.' };
    }
    const committed = await rt.worktrees.commit(worktree.id, rt.fileChanges.commitMessage(runId, await sliceSubject(rt, run, worktree, rt.pipeline.titleOf(runId) ?? run.objective.split('\n')[0].slice(0, 120))));
    if (!committed.ok) {
      return { state: 'blocked', files: [], text: `Its work could not be committed in its own copy (${committed.detail}).` };
    }
    rt.orchestration.setLanding(runId, null);
    put = await rt.pullRequests.open(runId);
    if (!put) {
      // (why is on the job, said by `PullRequests` as it failed)
      return { state: 'blocked', files: [], text: ((text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`)(rt.orchestration.landingOf(runId)?.text ?? 'its pull request could not be opened') };
    }
  }
  if (!put || put.state === 'merged') {
    return rt.land(runId);
  }
  const named = `pull request${put.number ? ` #${put.number}` : ''}`;
  return put.state === 'open' ? { state: 'pr_open', files: [], text: `Its ${named} is open.`, number: put.number, url: put.url } : { state: 'pr_closed', files: [], text: `its ${named} was closed without being merged`, number: put.number, url: put.url };
}

/**
 * The last step of pull-request mode: the commit that holds the slice's work was made on the remote, so the project
 * folder is brought up to date FROM the remote and the slice's branch is not merged a second time (`core/update.ts`).
 * The folder is put right and moved forward by the core's own folder move; without it, nothing is
 * pulled and the answer is `blocked`. The slice is merged at the remote's commit.
 * When it cannot be done the folder is left as it is, and why is said on the slice and in a note of Relay's.
 */
export async function landFromRemote(rt: RuntimeHost, run: Run, worktree: Worktree, title: string, mergeCommit: string | null): Promise<LandResult> {
  const project = worktree.repoRoot;
  const remote = await remoteOf(rt.gitRunner, project);
  const main = rt.newCore.on(project) ? await rt.newCore.mainOf(project) : undefined;
  const result: UpToDate = !remote
    ? { state: 'blocked', text: 'Its pull request was merged, but this project no longer has a remote to bring the project folder up to date from.' }
    : main && rt.copiesHome
      ? await moveToRemote({ git: rt.gitRunner, project, main, home: rt.copiesHome, remote, mergeCommit, branch: worktree.branch, note: (note) => rt.git.record({ repoRoot: project, place: 'checkout', kind: note.kind, outcome: 'note', text: note.text, detail: note.detail, ref: note.ref, runId: run.id }) })
      : { state: 'blocked', text: 'Its pull request was merged, but the project folder could not be brought up to date from the remote.' };
  rt.core.log.info('run.landed_from_remote', { runId: run.id, state: result.state, core: !!main });
  if (result.state === 'blocked') {
    // (said once for each reason, as a note with no buttons: the slice itself carries what can be done)
    const id = `pr-not-in:${run.id}:${createHash('sha1').update(result.text).digest('hex').slice(0, 8)}`;
    if (rt.projectChats.post(project, { id, text: `"${title}": ${result.text}`, actions: [] })) {
      rt.projectChats.settle(project, id, { state: 'done' });
    }
    return { state: 'blocked', files: [], text: result.text };
  }
  // (its copy holds nothing that is not in the project now: its work came in from the remote)
  await rt.worktrees?.remove(worktree.id, { discard: true }).catch(() => undefined);
  const into = main ?? (await rt.gitRunner.run(project, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
  return { state: 'added', files: result.files, text: '', commit: result.commit.slice(0, 7), into };
}
