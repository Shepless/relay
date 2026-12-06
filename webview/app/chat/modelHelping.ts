import type { Work } from '../../../src/shared/contracts/dashboard';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import { sameValue } from '../../../src/shared/patch';
import type { Bridge } from '../bridge';

/** What a chat knows of who helps in it: its helpers, the work as the engine reads it, and (in a tab of its own) its job. */
export interface Helping {
  workers: WorkerRow[];
  work: Work | undefined;
  job: JobView | undefined;
}
type WorkerRow = RuntimeResult<'session.workers'>[number];

/**
 * Reads who helps in a chat, in one go: the helpers and the work asked for together, and the job only where its
 * strip is drawn (`withJob`: a chat in a tab of its own; Relay's own window never draws it, so never asks). What
 * could not be read is kept as it was. The answer is what to make of the chat's reading so far: one change of state,
 * and none at all when everything says what it said (`keptHelping`).
 */
export async function readHelping(bridge: Pick<Bridge, 'request'>, sessionId: string, withJob: boolean): Promise<(before: Helping) => Helping> {
  const [workers, tree] = await Promise.all([bridge.request('session.workers', { sessionId }), bridge.request('session.work', { sessionId })]);
  const view = withJob && tree.ok && tree.value.runId ? await bridge.request('job.view', { runId: tree.value.runId }) : undefined;
  return (before) => keptHelping(before, { workers: workers.ok ? workers.value : before.workers, work: tree.ok ? tree.value : before.work, job: tree.ok ? (view?.ok ? view.value : undefined) : before.job });
}

/** `next`, with every part that says the same as before being the one from before: nothing that did not change is drawn again. */
export function keptHelping(before: Helping, next: Helping): Helping {
  const workers = sameValue(before.workers, next.workers) ? before.workers : next.workers;
  const work = sameValue(before.work, next.work) ? before.work : next.work;
  const job = sameValue(before.job, next.job) ? before.job : next.job;
  return workers === before.workers && work === before.work && job === before.job ? before : { workers, work, job };
}
