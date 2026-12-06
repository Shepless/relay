import { approvedOf, goOf, heldOf, isWait, planOf, stateOf, type LogEvent } from './sliceLog';
import type { At, PipelineHost } from './pipelineTypes';
import { building, USAGE_BACK } from './steps/building';
import { checking } from './steps/checking';
import { merging } from './steps/merging';
import { answered } from './pipelineOwner';
import { replanning } from './steps/replan';
import { testing } from './steps/testing';

/** What the pipeline's running and its one look at a slice reach of it, beyond what every step does. */
export interface PipelineDriveHost extends PipelineHost {
  stopped: boolean;
  timer: ReturnType<typeof setInterval> | undefined;
  readonly stopListening: (() => void)[];
  readonly advancing: Map<string, Promise<void>>;
  readonly pokes: Map<string, ReturnType<typeof setTimeout>>;
  all(): void;
  pokeRun(runId: string): void;
  waited(runId: string, on: 'merge' | 'tests', behind: string | null, ms?: number): void;
  testsLabel(runId: string): string;
}

// ---- When it runs --------------------------------------------------------------------------------

/** Engine start: every slice not merged is looked at, and from now on whenever something of its job changes. */
export function start(host: PipelineDriveHost): void {
  host.stopped = false;
  const { core, sessions, store, orchestrator } = host.deps;
  host.stopListening.push(
    core.onChange((event) => {
      if (event.table === 'baselines') {
        for (const sliceId of host.log.unfinished()) {
          host.poke(sliceId);
        }
      } else if ((event.table === 'tasks' || event.table === 'dispatches' || event.table === 'runs') && event.runId) {
        host.pokeRun(event.runId);
      }
    }),
    sessions.onTurnEnded(({ session }) => {
      const dispatch = session.dispatchId ? orchestrator.currentDispatch(session.id) : undefined;
      const runId = dispatch ? store.getTask(dispatch.taskId)?.runId : undefined;
      // (a chat's own active jobs, by the index on the chat that coordinates them: not every job ever)
      for (const run of runId ? [runId] : core.all<{ id: string }>("SELECT id FROM runs WHERE coordinator_session_id = ? AND state = 'active' ORDER BY created_at, rowid", session.id).map((one) => one.id)) {
        host.pokeRun(run);
      }
    }),
    sessions.onRuntimeAnswer((_sessionId, question, answer) => {
      const hold = question.payload.coreHold as { sliceId?: unknown } | undefined;
      if (hold && typeof hold.sliceId === 'string' && 'optionId' in answer) {
        void answered(host, hold.sliceId, answer.optionId);
      }
    }),
  );
  host.timer = setInterval(() => host.all(), host.deps.timing?.tickMs ?? 60_000);
  host.timer.unref?.();
  host.all();
}

export function stop(host: PipelineDriveHost): void {
  host.stopped = true;
  clearInterval(host.timer);
  for (const stop of host.stopListening.splice(0)) {
    stop();
  }
  for (const timer of host.pokes.values()) {
    clearTimeout(timer);
  }
  host.pokes.clear();
}

/** Resolves when no advance is under way and none is about to begin. For tests and shutdown. */
export async function quiet(host: PipelineDriveHost): Promise<void> {
  while (host.advancing.size || host.pokes.size) {
    await Promise.allSettled([...host.advancing.values()]);
    if (host.pokes.size) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

// ---- What the rest of Relay asks -----------------------------------------------------------------

/** For a job of the pipeline's: whether Relay is at work on it (true), or it rests held for the owner, stopped, put up as a pull request or merged (false). Undefined: not the pipeline's. */
export function atWork(host: PipelineDriveHost, runId: string): boolean | undefined {
  const record = host.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
  if (!record || !host.log.has(record.id)) {
    return undefined;
  }
  const events = host.log.of(record.id);
  if (!goOf(events).some((event) => event.kind === 'begun' && event.data.runId === runId)) {
    return undefined;
  }
  const held = heldOf(events);
  const state = stateOf(events);
  // (put up as a pull request: it waits on the project's own checks, perhaps for days, and takes no place among the builds under way)
  const putUp = planOf(events).filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && !isWait(event)).at(-1)?.data.step === 'put_up';
  return state !== 'merged' && state !== 'released' && held?.kind !== 'owner' && held?.kind !== 'stopped' && !putUp;
}

/** Something said about a slice from outside the pipeline (its knowledge was kept up to date): a line of its Activity. Said once. */
export function said(host: PipelineDriveHost, sliceId: string, text: string): void {
  if (!host.log.has(sliceId) || host.log.of(sliceId).some((event) => event.kind === 'note' && event.data.text === text)) {
    return;
  }
  host.log.add(sliceId, 'note', { text }, host.deps.slice(sliceId)?.runId);
}

/** Whether any unfinished pipeline slice is currently held for usage waiting on `sessionId`. */
export function waitingForUsage(host: PipelineDriveHost, sessionId: string): boolean {
  return host.log.unfinished().some((sliceId) => {
    const held = heldOf(host.log.of(sliceId));
    return held?.kind === 'usage' && held.sessionId === sessionId;
  });
}

/**
 * Usage is back for a chat a limit stopped (its limit started again, or the owner said "Carry on now"): a slice
 * that waits for it carries on, by its step being given again in that chat. True when a slice was waiting on it:
 * nothing else is then to be said to that chat.
 */
export function carryOn(host: PipelineDriveHost, sessionId: string): boolean {
  let carried = false;
  for (const sliceId of host.log.unfinished()) {
    const held = heldOf(host.log.of(sliceId));
    if (held?.kind === 'usage' && held.sessionId === sessionId) {
      host.clearTriedFor(sliceId);
      host.log.add(sliceId, 'released', { why: USAGE_BACK }, host.deps.slice(sliceId)?.runId);
      host.deps.sync();
      host.poke(sliceId, 0);
      carried = true;
    }
  }
  return carried;
}

/**
 * Runs one of Relay's test runs for a job in a test slot (`TestSlots`: at most N at once on this computer, across
 * every project). Waiting for one is in its slice's list: when it begins, whom it waits for, and how long it took.
 */
export async function inTestSlot<T>(host: PipelineDriveHost, runId: string, work: () => Promise<T>): Promise<T> {
  const slots = host.deps.testSlots;
  if (!slots) {
    return work();
  }
  let since: number | undefined;
  let behind: string | null = null;
  const release = await slots.take(host.testsLabel(runId), (who) => {
    since ??= Date.now();
    behind = who;
    host.waited(runId, 'tests', who);
  });
  if (since !== undefined) {
    host.waited(runId, 'tests', behind, Date.now() - since);
  }
  try {
    return await work();
  } finally {
    release();
  }
}

// ---- The machine ---------------------------------------------------------------------------------

/** One look at a slice: does the next thing. True when there may be more to do at once; false when it now waits. */
export async function once(host: PipelineDriveHost, sliceId: string): Promise<boolean> {
  const { store, newCore } = host.deps;
  const events = host.log.of(sliceId);
  const state = stateOf(events);
  const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
  const record = host.deps.slice(sliceId);
  const run = begun ? store.getRun(begun.data.runId) : undefined;
  if (!begun || !record || !run || state === 'planned' || state === 'merged' || state === 'released') {
    return false;
  }
  const copy = run.worktreeId ? host.deps.worktrees?.get(run.worktreeId) : undefined;
  const at: At = { sliceId, events, record, run, begun, project: record.project, copy: copy?.state === 'ready' ? copy : undefined };
  const held = heldOf(events);
  if (held?.kind === 'owner' || held?.kind === 'stopped') {
    return false;
  }
  // (in the project already, and what follows was cut short: said now, whatever became of its job since)
  if (store.landedAt(run.id) !== null && approvedOf(events)) {
    return merging(host, at);
  }
  if (run.state !== 'active') {
    // (its job was stopped or closed from outside the pipeline: it is where it is, and says so)
    host.add(at, 'held', { kind: 'stopped', text: 'Its job was stopped; its work is kept.', will: 'Build it again to carry on from that work.', tried: [] });
    return false;
  }
  if (held?.kind === 'baseline') {
    // It carries on when a baseline run that ended after it was held has passed: the one before the hold says nothing new
    const baseline = newCore.baselineOf(at.project);
    const since = baseline && !baseline.running && (baseline.at ?? 0) > held.since;
    // (nobody has run it since: it is run now. One that failed has said so already, and is run again by its own rules)
    if (!since && !baseline?.running && newCore.passing(at.project)) {
      void newCore.runBaseline(at.project).catch(() => undefined);
    }
    if (!since || !newCore.passing(at.project)) {
      return false;
    }
    host.add(at, 'released', { why: 'the project installs and its tests run again' });
    return true;
  }
  if (held?.kind === 'usage') {
    // It carries on when usage is back (`carryOn`). The safety net: its chat is no longer one a limit has stopped
    // (it is gone, or something was said in it since), looked at no sooner than something blocked is tried again
    const chat = held.sessionId ? host.deps.journal.getSession(held.sessionId) : undefined;
    if (chat && (host.deps.usageOut?.(chat.id) !== false || Date.now() - (host.triedAt.get(sliceId) ?? 0) < (host.deps.timing?.retryMs ?? 60_000))) {
      return false;
    }
    host.add(at, 'released', { why: USAGE_BACK });
    return true;
  }
  if (held?.kind === 'retrying') {
    const waited = Date.now() - (host.triedAt.get(sliceId) ?? 0);
    const wait = host.deps.timing?.retryMs ?? 60_000;
    if (waited < wait) {
      host.poke(sliceId, wait - waited + 5);
      return false;
    }
    host.add(at, 'released', { why: 'trying again' });
    return true;
  }
  // Lead is re-planning it: nothing else happens to it until that is done
  const replan = goOf(events).filter((event): event is LogEvent<'replan'> => event.kind === 'replan').at(-1);
  if (replan?.data.step === 'asked') {
    return replanning(host, at, replan);
  }
  if (state === 'building') {
    return building(host, at);
  }
  if (state === 'testing') {
    return testing(host, at);
  }
  return approvedOf(events) ? merging(host, at) : checking(host, at);
}
