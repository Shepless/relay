import type { Run } from '../../shared/contracts/orchestration';
import type { SliceRecord, SliceState, SliceView } from '../../shared/contracts/slices';
import { heldToBuild } from '../../shared/core';
import { summaryOf, timesAt, type SliceSummary } from '../core/sliceSummary';
import type { RuntimeHost } from '../runtimeHost';

/** The agent that built a job's work (the builder of its last build, check and review). */
export function builderOf(rt: RuntimeHost, runId: string): string | undefined {
  const loop = rt.orchestration
    .listLoops(runId)
    .filter((candidate) => candidate.kind === 'review_loop')
    .at(-1);
  return typeof loop?.config.builder === 'string' ? loop.config.builder : rt.pipeline.builderOf(runId);
}

/** What is kept on a slice's row of where it stands (`SliceLog.stored`). */
export type StoredCore = NonNullable<ReturnType<RuntimeHost['pipeline']['log']['stored']>>;

/**
 * A slice of the new core as its record and its view show it: read from the summary kept on its row (`SliceLog.add`
 * writes it with each event), with only the parts that depend on the clock worked out now. Its event list is replayed
 * only for a row with a history and no summary written (one still Planned, which `summaryOf` does not show either).
 */
export function coreOf(rt: RuntimeHost, record: SliceRecord & Partial<StoredCore>): { state: SliceState; reason: string | null; view: NonNullable<SliceView['core']>; output: string | null; approved: boolean } | undefined {
  // (asked for every slice at every look: only one with a history is the pipeline's, and its row says so. A record
  // read with its summary (`SliceRecords.list`) carries it, and its row is not read again)
  const stored = record.logSeq !== undefined ? (record as StoredCore) : rt.pipeline?.log.stored(record.id);
  // (one put back to Planned has a history and no summary, as `summaryOf` has it: nothing to replay)
  if (!stored || stored.logSeq === 0 || stored.coreState === 'planned') {
    return undefined;
  }
  const summary = stored.coreJson ? (JSON.parse(stored.coreJson) as SliceSummary) : summaryOf(rt.pipeline.log.of(record.id));
  if (!summary) {
    return undefined;
  }
  // (all but the two parts that depend on the clock is the summary: its lengths at this moment, and a baseline's wait)
  const { times, view, ...rest } = summary;
  return { ...rest, view: { ...view, times: timesAt(times, rt.now()) }, ...(view.held?.kind === 'baseline' ? { waits: heldToBuild(rt.newCore.view(record.project), rt.now()) } : {}) };
}

/**
 * A clash, settled by an agent in the worktree it is in: the merge is left under way there with git's
 * markers in the files, the agent is given the one task of settling them, and what it left is then
 * checked (see Worktrees.settled). True when it is settled; otherwise the worktree is as it was.
 */
export async function settleClash(rt: RuntimeHost, input: { run: Run; worktreeId: string; agent: string; what: string; files: string[]; whileMerging?: boolean }): Promise<boolean> {
  if (!rt.worktrees) {
    return false;
  }
  const kept = await rt.worktrees.sync(input.worktreeId, { keep: true });
  if (!kept.ok) {
    return false;
  }
  if (!kept.value.clash.length) {
    return true; // (it no longer clashes)
  }
  const files = kept.value.clash;
  // (a slice of the new core: its reply ending is the signal, as for its build. Nothing depends on a report: what it
  // left is measured, `Worktrees.settled`)
  const core = coreStepFor(rt, input.run, 'clash');
  const started = rt.orchestrator.startTask(input.run, {
    title: `Settle a clash: ${input.what}`,
    spec: [
      `Other work was merged before this was, and both changed ${files.join(', ')}. A merge of that work is under way in this folder: ${files.length === 1 ? 'that file holds' : 'those files hold'} git's conflict markers (<<<<<<<, =======, >>>>>>>).`,
      'Settle each clash so that what BOTH changes were for is kept, and remove every marker. Change nothing else, and do not start the work again.',
      'When the files are right, stage them with `git add` and finish the merge with `git commit --no-edit`. Relay then runs the tests and merges it.',
      core ? 'Then end your reply. If you cannot settle it, say why in your reply.' : 'Report with report_done when it is done, or when you cannot settle it (say why in your summary).',
    ].join('\n\n'),
    role: 'other',
    agent: input.agent,
    whileMerging: input.whileMerging,
    ...(core ? { core } : {}),
  });
  if (started.ok) {
    // (a slice of the new core: its builder at work on the clash is a line of its list, from when it starts)
    const step = core && input.whileMerging ? { role: 'merge' as const, step: core.step, taskId: started.value.taskId, agent: input.agent } : undefined;
    if (step) {
      rt.pipeline.mergeLogged(input.run.id, 'agent_started', { ...step, reason: 'clash' });
    }
    const event = await started.value.ended;
    const sessionId = event.kind === 'reported' ? event.sessionId : rt.orchestration.getDispatch(started.value.dispatchId)?.sessionId;
    if (sessionId) {
      await rt.sessions.settled(sessionId);
    }
    if (step) {
      rt.pipeline.mergeLogged(input.run.id, 'agent_ended', { ...step, ok: event.kind === 'reported', ...(event.kind === 'reported' ? {} : { why: event.reason }), ...(sessionId ? { sessionId } : {}) });
    }
  }
  rt.core.log.info('clash.settle_ended', { runId: input.run.id, started: started.ok });
  return rt.worktrees.settled(input.worktreeId);
}

/**
 * The tests fail on work that is about to be merged: an agent finds out why and fixes it, in the folder the work
 * is in, before the owner hears of it. The cause may be the code or the folder itself (packages half installed,
 * a link replaced by a copy), so the agent is told to look at both. What it reported, the cause first; null when
 * it could not be asked or did not report.
 */
export async function repair(rt: RuntimeHost, input: { run: Run; agent: string; what: string; command: string; output: string; whileMerging?: boolean }): Promise<string | null> {
  // (a slice of the new core: its reply ending is the signal, and what it said is its account. The tests, run again,
  // are what says whether it is fixed: an agent that fixes it and reports nothing has still fixed it)
  const core = coreStepFor(rt, input.run, 'repair');
  const started = rt.orchestrator.startTask(input.run, {
    title: `Fix a failure: ${input.what}`,
    spec: [
      `The tests fail on ${input.what}, as it stands in this folder (\`${input.command}\`). It is not merged until they pass.`,
      'Find the cause first. It may be the code. It may also be this folder itself: packages that are missing or half installed, a shared folder that was replaced by a copy, a file the tests need that is not here. Fix whichever it is, here in this folder. Do not start the work again, and change no more than the fix needs.',
      `The end of the output:\n\n\`\`\`\n${input.output.slice(-4000)}\n\`\`\``,
      core
        ? 'Then end your reply with one plain sentence that says what the cause was, and what you did. If you cannot fix it, say what the cause is and what the owner would have to do.'
        : 'Commit any code you change. Then report with report_done. Begin your summary with one plain sentence that says what the cause was, then say what you did. If you cannot fix it, say what the cause is and what the owner would have to do.',
      core ? 'Relay runs the tests again when your reply ends.' : 'Relay runs the tests again when you report.',
    ].join('\n\n'),
    role: 'other',
    agent: input.agent,
    whileMerging: input.whileMerging,
    ...(core ? { core } : {}),
  });
  if (!started.ok) {
    return null;
  }
  // (a slice of the new core: its builder at work on the failure is a line of its list, from when it starts)
  const step = core && input.whileMerging ? { role: 'merge' as const, step: core.step, taskId: started.value.taskId, agent: input.agent } : undefined;
  if (step) {
    rt.pipeline.mergeLogged(input.run.id, 'agent_started', { ...step, reason: 'repair' });
  }
  const event = await started.value.ended;
  const sessionId = event.kind === 'reported' ? event.sessionId : rt.orchestration.getDispatch(started.value.dispatchId)?.sessionId;
  if (sessionId) {
    await rt.sessions.settled(sessionId);
  }
  if (step) {
    const said = event.kind === 'reported' ? event.summary.trim().split('\n')[0].slice(0, 300) : '';
    rt.pipeline.mergeLogged(input.run.id, 'agent_ended', { ...step, ok: event.kind === 'reported', ...(event.kind === 'reported' ? {} : { why: event.reason }), ...(sessionId ? { sessionId } : {}), ...(said ? { said } : {}) });
  }
  rt.core.log.info('failure.repair_ended', { runId: input.run.id, reported: event.kind === 'reported' });
  if (core && event.kind === 'reported') {
    return event.summary.trim().slice(0, 1500) || 'It ended its reply without saying what the cause was.';
  }
  return event.kind === 'reported' && event.summary.trim() ? event.summary.trim().slice(0, 1500) : null;
}

/**
 * For a job of the new core's pipeline: the step an agent is given while its slice is being merged (a clash to
 * settle, a failure on the merged result to fix), named so that each is its own, and ended by its reply ending
 * (docs/plans/relay-core.md, rule 3). Undefined for any other job, which reports as before.
 */
export function coreStepFor(rt: RuntimeHost, run: Run, what: 'clash' | 'repair'): { ends: 'turn'; step: string } | undefined {
  if (!rt.pipeline.ownsRun(run.id)) {
    return undefined;
  }
  const n = rt.orchestration.listTasks(run.id).filter((task) => rt.orchestrator.coreStep(task.id)?.step.startsWith(`${what}#`)).length + 1;
  return { ends: 'turn', step: `${what}#${n}` };
}
