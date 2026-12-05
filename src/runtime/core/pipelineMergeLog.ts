import { planOf, type LogData, type LogEvent } from './sliceLog';
import type { PipelineHost } from './pipelineTypes';

/**
 * The tests Relay ran on a job's merged result, in the merge copy (the merge's step c): written to the slice's list
 * as they end, so its Activity and its proof show what was run there and not only what was run on its builder's copy.
 */
export function mergeTested(host: PipelineHost, runId: string, ran: Omit<LogData['test'], 'merged'>): void {
  mergeLogged(host, runId, 'test', { ...ran, merged: true });
}

/** Something Relay did for a job while merging it, said in its slice's list. */
export function mergeNoted(host: PipelineHost, runId: string, text: string): void {
  mergeLogged(host, runId, 'note', { text });
}

/**
 * What happened during a job's merge, outside the pipeline's own steps (`Runtime.landCore`): main had moved on, a
 * clash was found or settled, the tests began on the merged result, an agent was given the clash or the failure and
 * how its go ended. Written to its slice's list as it happens, so its "Now:" line and its timeline say it while it
 * is under way. The one way the merge writes to a slice's list; nothing for a job that is not the pipeline's.
 */
export function mergeLogged<K extends 'merge' | 'merge_step' | 'test' | 'note' | 'agent_started' | 'agent_ended'>(host: PipelineHost, runId: string, kind: K, data: LogData[K]): void {
  const record = host.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
  if (record && host.ownsRun(runId)) {
    host.log.add(record.id, kind, data, runId);
  }
}

/** The commit a job's slice was built from, as its list has it (`begun.base`). */
export function baseOf(host: PipelineHost, runId: string): string | undefined {
  const record = host.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
  return record ? host.log.of(record.id).filter((event): event is LogEvent<'begun'> => event.kind === 'begun' && event.data.runId === runId).at(-1)?.data.base : undefined;
}

/**
 * The slice's latest clean non-merged, non-`none` passing test run in the current plan (`base` commit on `main`
 * and exact `tree` stamp), so the merge can skip re-running the identical suite when `main` has not moved.
 */
export function preTestedOf(host: PipelineHost, runId: string): { base: string; tree: string } | undefined {
  const record = host.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
  if (!record) {
    return undefined;
  }
  const events = host.log.of(record.id);
  const lastTest = planOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
  if (!lastTest || lastTest.data.exit !== 0 || lastTest.data.cannotStart || lastTest.data.none || !lastTest.data.stamp) {
    return undefined;
  }
  const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun' && event.data.runId === runId).at(-1);
  const worktreeId = host.deps.store.getRun(runId)?.worktreeId;
  const base = lastTest.data.base || begun?.data.base || (worktreeId ? host.deps.worktrees?.get(worktreeId)?.baseCommit : undefined);
  return base ? { base, tree: lastTest.data.stamp } : undefined;
}

/** One of the merge's own steps ended for a job, with how long it took: recorded in its slice's list (`merge_step`). */
export function mergeStep(host: PipelineHost, runId: string, name: LogData['merge_step']['name'], ms: number): void {
  mergeLogged(host, runId, 'merge_step', { name, ms: Math.max(0, Math.round(ms)) });
}

/** A job's slice waits its turn (for the merge lock, or a test slot), or its wait ended (`ms`): written to its list, so its line and its times say it. */
export function waited(host: PipelineHost, runId: string, on: 'merge' | 'tests', behind: string | null, ms?: number): void {
  mergeLogged(host, runId, 'merge', { step: on === 'merge' ? 'waiting_lock' : 'waiting_slot', behind, ...(ms !== undefined ? { ms: Math.max(0, Math.round(ms)) } : {}) });
}

/** What another run waiting on a job's tests is told they are: "the tests of M2 11". */
export function testsLabel(host: PipelineHost, runId: string): string {
  return `the tests of ${host.deps.nameOf?.(runId) ?? host.titleOf(runId)?.slice(0, 60) ?? 'another slice'}`;
}
