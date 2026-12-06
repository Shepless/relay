import { approvedOf, goOf, heldOf, openSteps, stateOf, type LogEvent } from './sliceLog';
import type { PipelineHost } from './pipelineTypes';

/** The owner stops a slice: it is held as stopped, its work kept. Returns its job, for the caller to stop its agents; undefined when there is nothing to stop. */
export function stop_(host: PipelineHost, sliceId: string): { runId: string } | undefined {
  const events = host.log.of(sliceId);
  const state = stateOf(events);
  const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
  if (!begun || state === 'planned' || state === 'merged' || state === 'released' || heldOf(events)?.kind === 'stopped') {
    return undefined;
  }
  host.clearTriedFor(sliceId);
  host.clearSliceLimits(events);
  host.log.add(sliceId, 'held', { kind: 'stopped', text: 'Stopped by you; its work is kept.', will: 'Build it again to carry on from that work.', tried: [] }, begun.data.runId);
  host.deps.sync();
  return { runId: begun.data.runId };
}

/**
 * Merges a slice that passed its check, now, through its normal merge (the owner removes the project and asked for
 * what is finished to be merged first). Null once it is merged; else why not, in a plain sentence. A slice that
 * waits to try again, or for usage, is let go first; one held for the owner or stopped is not merged.
 */
export async function mergeNow(host: PipelineHost, sliceId: string): Promise<string | null> {
  const events = host.log.of(sliceId);
  const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
  if (!begun || !approvedOf(events)) {
    return 'it has not passed its check';
  }
  const state = stateOf(events);
  if (state === 'merged' || state === 'released') {
    return null;
  }
  const held = heldOf(events);
  if (held && held.kind !== 'retrying' && held.kind !== 'usage') {
    return held.text;
  }
  if (held) {
    host.log.add(sliceId, 'released', { why: 'merged before the project is removed from Relay' }, begun.data.runId);
  }
  await host.advance(sliceId);
  const after = host.log.of(sliceId);
  return stateOf(after) === 'merged' || stateOf(after) === 'released' ? null : (heldOf(after)?.text ?? 'it could not be merged');
}

/** The owner says to try a held slice again, from where it is. False when nothing holds it for them. */
export function retry(host: PipelineHost, sliceId: string, why = ''): boolean {
  const events = host.log.of(sliceId);
  const held = heldOf(events);
  const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
  if (!begun || held?.kind !== 'owner') {
    return false;
  }
  const approved = approvedOf(events) ? events.filter((event): event is LogEvent<'approved'> => event.kind === 'approved').at(-1) : undefined;
  host.clearTriedFor(sliceId);
  host.log.add(sliceId, 'retried', { by: 'owner', why }, begun.data.runId);
  // (its check stands: tried again, it goes on from the merge, not through its check a second time)
  if (approved) {
    host.log.add(sliceId, 'approved', approved.data, begun.data.runId);
  }
  // (held on a check that would not be satisfied: the go-ahead is "build it again from a new plan", so Lead is
  // asked for one first, whichever button said it: the question's, or the slice's own on the Board)
  if (held.again === 'replan' && !approved) {
    const chat = host.deps.store.getRun(begun.data.runId)?.coordinatorSessionId;
    const failing = goOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    const why = failing && failing.data.exit !== 0 && !failing.data.none ? 'its tests still fail and its builder could not find why, and you asked Lead to look at it' : 'its check was still not satisfied, and you asked for a new plan';
    host.log.add(sliceId, 'replan', { step: 'asked', why, by: 'owner', turns: chat ? host.deps.journal.listTurns(chat).length : 0 }, begun.data.runId);
  }
  closeQuestion(host, begun.data.runId, sliceId);
  host.deps.sync();
  host.poke(sliceId, 0);
  return true;
}

export async function answered(host: PipelineHost, sliceId: string, optionId: string): Promise<void> {
  if (optionId === 'again') {
    retry(host, sliceId);
    return;
  }
  if (optionId === 'planned') {
    await putBack(host, sliceId);
    return;
  }
  const stopping = optionId === 'stop' ? stop_(host, sliceId) : undefined;
  if (stopping) {
    await host.deps.orchestrator.stopRun(stopping.runId);
    host.deps.sync();
  }
}

/** A question of the pipeline's that is still open for a slice is closed: it was answered some other way (Try again on its card). */
export function closeQuestion(host: PipelineHost, runId: string, sliceId: string, optionId = 'again'): void {
  const { journal, store } = host.deps;
  const chat = store.getRun(runId)?.coordinatorSessionId;
  for (const item of chat ? journal.openQuestions(chat).filter((one) => (one.payload.coreHold as { sliceId?: string } | undefined)?.sliceId === sliceId) : []) {
    journal.upsertItem({ sessionId: item.sessionId, itemId: item.itemId, kind: 'question', mode: 'merge', payload: { state: 'answered', answer: { optionId }, automatic: true } });
  }
}

/**
 * Puts a slice back to Planned (the owner's "Put it back to Planned", or an agent's `slice_mark not_done` on a slice
 * not yet merged): its job is stopped and its copy removed, and it waits, unbuilt, for a new build, which starts
 * from its plan as it is then. Its list is kept, so its page still shows what happened. A plain reason when it
 * cannot be, else null.
 */
export async function putBack(host: PipelineHost, sliceId: string, by = 'You'): Promise<string | null> {
  const events = host.log.of(sliceId);
  const state = stateOf(events);
  const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
  if (!begun || state === 'planned') {
    return 'it is not being built: it is Planned already';
  }
  if (state === 'merged' || state === 'released') {
    return 'it is merged, so it cannot go back to Planned. Revert it from its page, or add a slice for what should change';
  }
  if (approvedOf(events) && host.deps.store.landedAt(begun.data.runId) !== null) {
    return 'it is being merged now';
  }
  const runId = begun.data.runId;
  host.clearTriedFor(sliceId);
  host.clearSliceLimits(events);
  closeQuestion(host, runId, sliceId, 'planned');
  // (each agent still at its step is ended in the list, so the list says no agent is at work once it is Planned)
  for (const open of openSteps(goOf(events))) {
    const { role, step, taskId, agent, round, key } = open.data;
    host.log.add(sliceId, 'agent_ended', { role, step, taskId, agent, ok: false, why: 'stopped', ...(round !== undefined ? { round } : {}), ...(key !== undefined ? { key } : {}) }, runId);
  }
  host.log.add(sliceId, 'state', { to: 'planned', why: by }, runId);
  host.deps.log.info('pipeline.put_back', { sliceId, runId, by });
  await host.deps.orchestrator.stopRun(runId);
  const copy = host.deps.store.getRun(runId)?.worktreeId;
  if (copy) {
    await host.deps.worktrees?.remove(copy, { discard: true }).catch(() => undefined);
  }
  host.deps.putBack?.(sliceId);
  host.deps.sync();
  return null;
}

/** Whether a slice's plan may be changed now (`slice_save` with a plan): Planned, held for the owner, stopped, or while Lead is asked to re-plan it. */
export function planMayChange(host: PipelineHost, sliceId: string): boolean {
  const events = host.log.of(sliceId);
  const state = stateOf(events);
  if (state === 'planned') {
    return true;
  }
  if (state === 'merged' || state === 'released') {
    return false;
  }
  const held = heldOf(events);
  const replan = goOf(events).filter((event): event is LogEvent<'replan'> => event.kind === 'replan').at(-1);
  return held?.kind === 'owner' || held?.kind === 'stopped' || replan?.data.step === 'asked';
}

/** The id of the backup of the owner's data taken just before a slice's merge (Revert offers it back), when one was. */
export function backupOf(host: PipelineHost, sliceId: string): { id: string; at: number } | undefined {
  return host.log.of(sliceId).filter((event): event is LogEvent<'backup'> => event.kind === 'backup').at(-1)?.data;
}

/** The backup of the owner's data taken before a job's merge: written to its slice's list as it is taken. */
export function backedUp(host: PipelineHost, runId: string, backup: { id: string; at: number }): void {
  const record = host.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
  if (record && host.ownsRun(runId)) {
    host.log.add(record.id, 'backup', backup, runId);
  }
}

/** The running product was brought up to date after a job's merge (`ProductRefresh`): written to its slice's list as "product refreshed". */
export function refreshed(host: PipelineHost, runId: string, refreshed: { ok: boolean; text: string; ms: number }): void {
  const record = host.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
  if (record && host.ownsRun(runId)) {
    host.log.add(record.id, 'refreshed', refreshed, runId);
  }
}
