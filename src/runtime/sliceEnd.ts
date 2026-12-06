import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { Run } from '../shared/contracts/orchestration';
import type { ActivityEntry, SliceRecord } from '../shared/contracts/slices';
import { DISMISS } from '../shared/needs';
import { planTaken } from './board/activity';
import { helperJobEnded, settledChat } from './board/dashboard';
import { activityOfLog, proofOf as coreProofOf, triesOf } from './core/sliceLog';
import { revertIn } from './git/revert';
import { upkeepLine } from './knowledge/Upkeep';
import { recordPath, recordsRoot } from './records';
import { sliceReceipt, sliceResultLine, type SliceReceiptFacts } from './slices/SliceReceipt';
import type { RuntimeHost } from './runtimeHost';
import { settleChat } from './openQuestions';

/**
 * A slice has just become done, or failed. Its one line is said in the chat that built it, and its
 * receipt is written: one per slice, in the same short form, replacing the one from an earlier try,
 * and committed by Relay as its own file.
 */
/** Runs the project check on a job's files as they are, and tells the chat that asked how it went, as a message. */
export function checkAndTell(rt: RuntimeHost, run: Run, cwd: string, caller: string, project: string | undefined, about = '', then?: () => void): void {
  void rt.checks
    .run({ runId: run.id, cwd, askSessionId: caller, project })
    .then((outcome) => {
      const said =
        outcome.kind === 'ran'
          ? `The project check ${outcome.check.state} (\`${outcome.check.command}\`, exit code ${outcome.check.exitCode ?? 'none'}).${outcome.check.state === 'passed' ? '' : `\n\nThe end of its output:\n\n${outcome.tail.slice(-4000)}`}`
          : outcome.kind === 'none'
            ? 'This project has no check command.'
            : outcome.kind === 'refused'
              ? 'The user did not allow the check command to run.'
              : 'This folder is not in git, so a check result could not be tied to a state of the files.';
      rt.orchestrator.notifyCoordinator(run, caller, { subject: `Project check${about}: ${outcome.kind === 'ran' ? outcome.check.state : outcome.kind}`, body: said, payload: outcome.kind === 'ran' ? { checkId: outcome.check.id, state: outcome.check.state } : { state: outcome.kind } });
    })
    .finally(then);
}

/**
 * An agent in a chat asks for the project's tests to be run: on a slice's work as it is now, in the slice's own
 * folder; on a milestone's combined work, in the milestone's folder; or, with neither, on the project as it is
 * in the user's own folder. Returns why not, or null once it has started: the result arrives in that chat as a
 * message. A slice's run is evidence for the slice; the other two are a short job of the chat's own.
 */
export function checkFor(rt: RuntimeHost, caller: string, project: string, target: { slice?: string; milestone?: string }): string | null {
  if (target.slice) {
    const record = rt.sliceRecords.get(project, target.slice);
    const run = record?.runId ? rt.orchestration.getRun(record.runId) : undefined;
    if (!record || !run) {
      return 'it has never been built, so there is no work of its own to test';
    }
    if (record.state === 'building' || record.state === 'checking' || record.state === 'reviewing') {
      return 'it is being built now, and Relay runs its tests itself as part of that';
    }
    const worktree = run.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined;
    if (worktree?.state !== 'ready') {
      return 'its work is no longer in a folder of its own (it was merged, or the folder was removed), so there is nothing of its own to test. Its milestone, or the project itself, can be tested.';
    }
    checkAndTell(rt, run, worktree.path, caller, worktree.repoRoot, ` of ${nodePath.posix.basename(record.specPath)}`);
    return null;
  }
  let cwd = project;
  let about = ' of the project as it is';
  if (target.milestone) {
    const record = rt.milestones.get(project, target.milestone);
    const worktree = record?.worktreeId ? rt.worktrees?.get(record.worktreeId) : undefined;
    if (!record || worktree?.state !== 'ready') {
      return record?.state === 'done' ? 'this milestone is merged, so its work is in the project now: test the project itself (leave slice and milestone out)' : 'this milestone has no work of its own yet: none of its slices has been merged into it';
    }
    if (record.state === 'merging') {
      return 'it is being merged now, and Relay runs its tests itself as part of that';
    }
    cwd = worktree.path;
    about = ` of the milestone ${record.title || record.key}`;
  }
  if (!rt.journal.getSession(caller)) {
    return 'unknown session';
  }
  // (a short job of the chat's own, so the result is on record with the code it ran on)
  const run = rt.orchestration.createRun({ objective: `The tests${about}`, coordinatorSessionId: caller });
  checkAndTell(rt, run, cwd, caller, project, about, () => rt.orchestration.setRunState(run.id, 'completed'));
  return null;
}

/**
 * A Revert slice's copy, as it is made (stage 5, Part E): the commit Relay recorded when it added the slice being
 * reverted is reverted in it (`revertIn`) before its builder starts. A clash is left marked in the files for the
 * builder to settle, as any clash is. History is never rewritten: the revert is new work, added like any slice's.
 */
export async function revertIfAsked(rt: RuntimeHost, run: Run, folder: string): Promise<void> {
  const project = run.specPath ? rt.journal.getSession(run.coordinatorSessionId)?.cwd : undefined;
  const reverts = project && run.specPath ? rt.slicePlanOf?.(project, run.specPath)?.reverts : undefined;
  const commit = project && reverts ? rt.sliceRecords.get(project, reverts)?.mergeCommit : undefined;
  if (!commit) {
    return;
  }
  const done = await revertIn(rt.gitRunner, folder, commit);
  if (done.ok) {
    rt.core.log.info('slice.reverted_in_copy', { runId: run.id, commit, clash: done.clash.length });
  } else {
    rt.core.log.warn('slice.revert_failed', { runId: run.id, commit, problem: done.detail });
  }
}

/** What a slice's merge changed is handed to knowledge upkeep (`Upkeep.afterMerged`): the files, and those it renamed. */
export async function keepKnowledge(rt: RuntimeHost, record: SliceRecord): Promise<void> {
  const diff = await rt.gitRunner.run(record.project, ['diff', '--name-status', '-M', `${record.mergeCommit}^1`, record.mergeCommit as string]);
  if (diff.code !== 0) {
    return;
  }
  const changed: string[] = [];
  const renames: { from: string; to: string }[] = [];
  for (const line of diff.stdout.split('\n').filter(Boolean)) {
    const [status, from, to] = line.split('\t');
    if (status.startsWith('R') && from && to) {
      renames.push({ from, to });
      changed.push(from, to);
    } else if (from) {
      changed.push(from);
    }
  }
  rt.upkeep.afterMerged({
    project: record.project,
    changed,
    renames,
    done: (outcome) => {
      const line = upkeepLine(outcome);
      if (!line) {
        return;
      }
      // (a slice of the new core: a line of its event list, which is all its Activity is read from)
      if (rt.pipeline.owns(record.id)) {
        rt.pipeline.said(record.id, `kept the knowledge up to date · ${line.replace(/^Knowledge: /, '')}`);
      } else {
        rt.sliceRecords.knowledgeKept(record.id, line);
      }
    },
  });
}

/** The Activity of a slice of the new core: read from its event list alone. Undefined for any other slice. */
export function coreActivity(rt: RuntimeHost, project: string, specPath: string, plan?: { text: string; checks: number }): ActivityEntry[] | undefined {
  const record = rt.sliceRecords.get(project, specPath);
  if (!record || !rt.pipeline.owns(record.id)) {
    return undefined;
  }
  const kept = (taskId: string) => {
    const sessionId = rt.orchestration.listDispatches(taskId).at(-1)?.sessionId;
    return sessionId && rt.journal.getSession(sessionId) && !rt.journal.isInternal(sessionId) ? sessionId : null;
  };
  const events = rt.pipeline.log.of(record.id);
  // (its first line is the plan it was built from, as for any slice: `planTaken`, with what its list adds: the files
  // it may change, and who checks it)
  const begun = events.find((event): event is Extract<(typeof events)[number], { kind: 'begun' }> => event.kind === 'begun');
  const taken = plan && events.length ? planTaken(events[0].at, plan) : undefined;
  if (taken && begun) {
    const lanes = begun.data.lanes;
    const said = ['built it from its plan as it stood', [plan?.checks ? `${plan.checks} check${plan.checks === 1 ? '' : 's'}` : '', lanes.length ? `${lanes.length} file${lanes.length === 1 ? '' : 's'} it may change` : '', begun.data.reviewers.length ? `checked by ${begun.data.reviewers.join(' and ')}` : ''].filter(Boolean).join(', ')].filter(Boolean).join(': ');
    Object.assign(taken, { parts: [{ words: said }], text: said, detail: { ...(taken.detail ?? {}), ...(lanes.length ? { files: lanes.map((path) => ({ path, added: 0, removed: 0, why: null })) } : {}) } });
  }
  return [...(taken ? [taken] : []), ...activityOfLog(events, kept)];
}

export async function sliceEnded(rt: RuntimeHost, record: SliceRecord): Promise<void> {
  if (record.state !== 'done' && record.state !== 'failed') {
    return;
  }
  // (a Revert the owner asked to take their data back with: once it is in, the backup from before the slice it
  // reverts is put back, once)
  const restore = record.state === 'done' ? rt.slicePlanOf?.(record.project, record.specPath)?.restoreData : undefined;
  if (restore && !rt.projectState.get(`restored:${record.id}`)) {
    rt.projectState.set(`restored:${record.id}`, { backup: restore });
    const problem = await rt.product.restore(record.project, restore);
    if (problem) {
      rt.core.log.warn('slice.data_not_restored', { sliceId: record.id, problem });
    } else {
      rt.core.log.info('slice.data_restored', { sliceId: record.id });
    }
  }
  // Merged: the knowledge that covers what it changed is checked against the merged code and corrected, by itself
  // (decision 7). It starts now and holds nothing up; how it went is a line of the slice's Activity
  if (record.state === 'done' && record.mergeCommit) {
    void keepKnowledge(rt, record).catch(() => rt.core.log.warn('upkeep.failed', { sliceId: record.id }));
  }
  const run = record.runId ? rt.orchestration.getRun(record.runId) : undefined;
  const name = nodePath.posix.basename(record.specPath).replace(/\.md$/i, '');
  const title = rt.milestones.forSpec(record.project, record.specPath)?.titles?.[record.specPath] ?? name;
  const loop = run
    ? rt.orchestration
        .listLoops(run.id)
        .filter((candidate) => candidate.kind === 'review_loop')
        .at(-1)
    : undefined;
  const check = run ? rt.orchestration.listChecks(run.id).filter((candidate) => candidate.state === 'passed' || candidate.state === 'failed').at(-1) : undefined;
  const lastRound = run ? Math.max(0, ...rt.orchestration.listReviews(run.id).map((review) => review.round)) : 0;
  const reviews = run ? [...new Map(rt.orchestration.listReviews(run.id).filter((review) => review.round === lastRound).map((review) => [review.reviewerAgent, { reviewer: review.reviewerAgent, verdict: String(review.verdict) }])).values()] : [];
  // What the merge changed, counted from the merge itself
  const stat = record.mergeCommit ? await rt.gitRunner.run(record.project, ['diff', '--shortstat', `${record.mergeCommit}^1`, record.mergeCommit]) : undefined;
  const counted = stat?.code === 0 ? /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(stat.stdout) : null;
  const facts: SliceReceiptFacts = {
    title,
    state: record.state,
    reason: record.reason,
    mergeCommit: record.mergeCommit,
    mergedInto: record.mergedInto,
    at: record.mergedAt ?? record.updatedAt,
    specPath: record.specPath,
    acceptance: rt.acceptanceItems?.({ root: record.project, specPath: record.specPath })?.items.length ?? null,
    checks: ((ruled) => (ruled.length ? { met: ruled.filter((check) => check.status === 'met').length, of: ruled.length } : null))(rt.sliceRecords.checks(record.project, record.specPath)),
    evidence: ((evidence) => ({ recorded: evidence.length, current: evidence.filter((entry) => entry.current).length }))(rt.sliceRecords.evidence(record.project, record.specPath)),
    revision: ((revision) => (revision ? { n: revision.n, commit: revision.commit } : null))(rt.sliceRecords.revisions(record.project, record.specPath).at(-1)),
    changed: counted ? { files: Number(counted[1]), added: Number(counted[2] ?? 0), removed: Number(counted[3] ?? 0) } : null,
    tests: check ? { command: check.command, passed: check.state === 'passed', passCount: check.passCount } : null,
    reviews,
    tries: loop ? { n: loop.round, of: loop.maxRounds } : null,
    // (a slice of the pipeline's: its proof and its builds are its event list's, and nothing of the old tables)
    ...(rt.pipeline.owns(record.id) ? ((events) => ({ pipeline: { proof: coreProofOf(events), builds: triesOf(events).builds } }))(rt.pipeline.log.of(record.id)) : {}),
  };
  const receipt = nodePath.posix.join('.relay', 'reports', `slice-${name}.md`);
  // Its chat is told first, in one line; the receipt follows
  if (run && rt.journal.getSession(run.coordinatorSessionId)) {
    rt.journal.upsertItem({ sessionId: run.coordinatorSessionId, itemId: `slice-result:${run.id}`, kind: 'notice', payload: { noticeKind: 'slice_result', state: record.state, title, text: sliceResultLine(facts), specPath: record.specPath, receipt } });
  }
  // An earlier job's failure of the same slice no longer stands: it is merged (marked done too), or failed again since,
  // and only the newest failure keeps its "Try it again"
  if (record.runId) {
    retireSliceResults(rt, record.project, record.specPath, record.runId, record.state === 'done' ? (record.mergeCommit ? 'merged' : 'marked') : 'again');
  }
  try {
    fs.mkdirSync(nodePath.join(recordsRoot(record.project), 'reports'), { recursive: true });
    fs.writeFileSync(recordPath(record.project, receipt), sliceReceipt(facts));
  } catch {
    rt.core.log.warn('slice.receipt_failed', { sliceId: record.id });
  }
  rt.core.log.info('slice.ended', { sliceId: record.id, state: record.state });
}

/**
 * What an earlier job's chat said of a slice that failed there ("Failed … Try it again, or stop it?") is cleared once
 * it no longer stands (docs/how-relay-works.md, "No stale state"): the slice was built again and merged, marked done,
 * or failed again in a later job, whose own line says so. It stays, quiet, saying what became of it. Each job once.
 */
export function retireSliceResults(rt: RuntimeHost, project: string, specPath: string, keepRunId: string, how: 'merged' | 'marked' | 'again', runs = rt.orchestration.listRuns()): void {
  const commit = how === 'merged' ? rt.sliceRecords.ofRun(keepRunId)?.mergeCommit : undefined;
  const later = how === 'merged' ? `built again later and merged${commit ? ` as ${commit}` : ''}` : how === 'marked' ? 'later marked done' : 'built again later';
  for (const run of runs.filter((candidate) => candidate.id !== keepRunId && !rt.resultsRetired.has(candidate.id) && candidate.specPath?.replace(/\\/g, '/') === specPath && rt.journal.getSession(candidate.coordinatorSessionId)?.cwd === project)) {
    const itemId = `slice-result:${run.id}`;
    const said = rt.journal.getItem(run.coordinatorSessionId, itemId);
    if (said?.payload.state !== 'failed') {
      // (nothing to clear: no line, or one that did not fail; a failure written later is looked at again then)
      if (said) {
        rt.resultsRetired.add(run.id);
      }
      continue;
    }
    rt.journal.upsertItem({ sessionId: run.coordinatorSessionId, itemId, kind: 'notice', payload: { ...said.payload, state: 'superseded', failed: said.payload.text, text: `Failed in this job; ${later}.` } });
    rt.resultsRetired.add(run.id);
    rt.core.log.info('slice.result_retired', { runId: run.id, how });
  }
}

/** Why a slice has ended (stopped, merged, put back to Planned, deleted), from its record; undefined while it goes on. */
export function sliceEndedWhy(rt: RuntimeHost, specPath: string): string | undefined {
  const records = rt.core.all<{ state: string; runId: string | null }>('SELECT state, run_id AS runId FROM slices WHERE spec_path = ?', specPath);
  const record = records[0];
  if (!record) {
    // (deleted: unless a job of it is still at work)
    return rt.orchestration.listRuns().some((run) => run.state === 'active' && run.specPath?.replace(/\\/g, '/') === specPath) ? undefined : 'the slice was deleted';
  }
  if (records.length !== 1) {
    return undefined;
  }
  return !record.runId ? 'the slice was put back to Planned' : record.state === 'stopped' ? 'the slice was stopped' : record.state === 'done' ? 'the slice was merged' : undefined;
}

/**
 * A helper (a chat with a parent or a dispatch) that stopped with a problem or was cut off, whose job has ended,
 * is left as it is (`helperJobEnded`, or its slice ended). Looked at as such a chat or its job changes, and for
 * every chat at start.
 */
export function settleIfJobEnded(rt: RuntimeHost, sessionId: string): void {
  const session = rt.journal.getSession(sessionId);
  if (!session || (!session.parentSessionId && !session.dispatchId) || (session.state !== 'failed' && session.state !== 'interrupted') || settledChat(session)) {
    return;
  }
  const specPath = rt.sliceQuestions.sliceOfSession(sessionId);
  if (helperJobEnded(session, (id) => rt.journal.getSession(id), rt.orchestration) || (specPath && sliceEndedWhy(rt, specPath))) {
    settleChat(rt, sessionId, DISMISS.helperEnded);
  }
}
