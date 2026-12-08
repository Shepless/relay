// The live pipeline: the Work screen's mutations (`pipeline.*`, `release.decide`) run here over one `WorkflowRunner`, `MergeQueue`, `Worktrees`
// and the milestones' `Releases`. Every move is a lifecycle write in `project.db`, so the `plan`, `slice` and `releases` views follow by themselves.
// What runs now (each slice or release being driven, each retry timer) lives only here; a restart rebuilds it from the database (`recover`, then `resume`).
import type { RpcHandlerMap, SliceId, Workflow } from '@relay-v3/contract';
import { EfficiencyStore, type SqlConnection } from '@relay-v3/storage';
import type { MergeQueue } from '../git/merge-queue';
import type { Worktrees } from '../git/worktrees';
import type { ReleaseAdapters } from '../release/runner';
import { preflight } from '../routing/router';
import type { Snapshots } from '../views/session';
import { availabilityOf, routeHold } from './adapters';
import { writeMove, type UnifiedHold } from './fsm';
import { WorkflowRunner, type StepAdapters } from './runner';
import { Releases } from './releases';
import { addRevertSlice, recordLanded } from './revert';
import { reconcileAfterRestart, RuntimeStore, type SliceRuntime } from './runtime';

export interface CoordinatorOptions {
  readonly conn: SqlConnection;
  /** One adapter per step type; `merge` lands through `mergeQueue`. */
  readonly steps: StepAdapters;
  /** Wakes the slice at the head of the merge queue. */
  readonly mergeQueue: Pick<MergeQueue, 'on' | 'resume'>;
  readonly worktrees: Pick<Worktrees, 'recover' | 'removeForRun'>;
  readonly release: ReleaseAdapters;
  /** Resolves once the adapters' calls still running for `key` (a slice's id), or for any key when absent, have ended. */
  settled(key?: string): Promise<void>;
  /** The host's latest pushes: its workflows, catalog and subscriptions. */
  readonly snapshots: () => Snapshots;
  readonly now?: () => number;
}

type OnUsage = { id: string; detail: string | null; slug: string };
type Availability = NonNullable<ReturnType<typeof availabilityOf>>;
type PipelineHandlers = Pick<RpcHandlerMap, 'pipeline.build' | 'pipeline.stop' | 'pipeline.retry' | 'pipeline.putBack' | 'pipeline.revert' | 'pipeline.resolve' | 'release.decide'>;

const BUILDING_AT_ONCE = 4; // slices built at once, as the host's default agent lease cap; more wait queued

const UNMET_DEPENDENCIES = `SELECT d.depends_on_id AS id FROM slice_dependencies AS d JOIN slices AS o ON o.id = d.depends_on_id
  WHERE d.slice_id = ? AND o.state NOT IN ('completed', 'released')`;
const DEPENDENCIES_MET = `NOT EXISTS (SELECT 1 FROM slice_dependencies AS d JOIN slices AS o ON o.id = d.depends_on_id
  WHERE d.slice_id = s.id AND o.state NOT IN ('completed', 'released'))`;
const PLANNED = "SELECT s.id FROM slices AS s WHERE s.state = 'planned' AND s.hold_code IS NULL";
const READY_ALL = `${PLANNED} AND ${DEPENDENCIES_MET} ORDER BY s.milestone_id, s.position`;
const PLANNED_IN = `${PLANNED} AND s.milestone_id = ? ORDER BY s.position`;
/** A slice's place at the back of the queue: queued slices start in the order they were queued. */
const [NEXT_PLACE, QUEUE_PLACE] = ["SELECT coalesce(max(queued_seq), 0) + 1 AS n FROM slices WHERE state = 'queued'", 'UPDATE slices SET queued_seq = ? WHERE id = ?'];
const BUILDING = "SELECT count(*) AS n FROM slices WHERE state = 'active' AND hold_code IS NULL";
const STARTABLE = `SELECT s.id, coalesce(s.workflow_slug, s.slice_kind) AS slug FROM slices AS s
  WHERE s.state = 'queued' AND s.hold_code IS NULL AND ${DEPENDENCIES_MET} ORDER BY s.queued_seq, s.updated_at LIMIT ?`;
const RUNNING_OF_SLICE = `SELECT d.id FROM pipeline_runtime AS p JOIN step_dispatches AS d ON d.run_id = p.run_id
  WHERE p.slice_id = ? AND d.ended_at IS NULL`;
const SLICE_OF_RUN = 'SELECT slice_id AS sliceId FROM runs WHERE id = ?';
/** Held slices a retry lifts; one waiting at its gate is the owner's to pass, not a failure to retry. */
const HELD_IN = "SELECT id FROM slices WHERE milestone_id = ? AND hold_code IS NOT NULL AND hold_code <> 'waiting_owner'";
const ON_USAGE = "SELECT id, hold_detail_json AS detail, coalesce(workflow_slug, slice_kind) AS slug FROM slices WHERE hold_code = 'quota'";
const STOP_RUN = "UPDATE runs SET state = 'stopped', updated_at = ?1, ended_at = ?1 WHERE id = ?2 AND ended_at IS NULL";
const FORGET_RUNTIME = 'DELETE FROM pipeline_runtime WHERE slice_id = ?';
const DONE = { ok: true } as const;
const runnersOf = (detail: string | null): string[] => (detail === null ? [] : (JSON.parse(detail) as { runners?: string[] }).runners ?? []);
const fail = (what: string) => (error: unknown): void => console.error(`relay-engine: ${what}:`, error);

/** The first enabled happy-path step after `after` (a repair or replan included), as the runner moves on. */
function stepAfter(workflow: Workflow, after: string | null): string | null {
  const from = workflow.steps.findIndex((step) => step.step_name === after) + 1;
  return workflow.steps.slice(from).find((step) => step.enabled && step.step_type !== 'repair')?.step_name ?? null;
}

/** Why a queued slice cannot start on `workflow`: none by that name, no step it would run, or no slot to run it now; null when it can. */
function startHold(workflow: Workflow | undefined, slug: string, availability: Availability): UnifiedHold | null {
  if (!workflow) return { code: 'owner_requested', reason: `This project has no workflow "${slug}" to build the slice with` };
  if (stepAfter(workflow, null) === null) return { code: 'owner_requested', reason: `Workflow "${slug}" has no enabled step to build the slice with` };
  return preflight(workflow, availability);
}

export class PipelineCoordinator {
  readonly handlers: PipelineHandlers;
  private readonly conn: SqlConnection;
  private readonly runner: WorkflowRunner;
  private readonly releases: Releases;
  private readonly runtime: RuntimeStore;
  private readonly now: () => number;
  /** Each slice (by id) or release (`release:` id) being driven now; one asked again meanwhile runs again after. */
  private readonly driving = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Slices being stopped or put back: nothing drives them until that is written. */
  private readonly halting = new Set<string>();
  private closed = false;

  constructor(private readonly options: CoordinatorOptions) {
    const { conn } = options;
    this.conn = conn;
    this.now = options.now ?? Date.now;
    // With no replan step a slice that would replan is held for the owner instead.
    this.runner = new WorkflowRunner({ conn, adapters: options.steps, replanStep: null, now: this.now });
    this.releases = new Releases({ conn, adapters: options.release, now: this.now, workflows: () => options.snapshots().workflows?.workflows });
    this.runtime = new RuntimeStore(conn);
    options.mergeQueue.on('wake', (sliceId) => this.drive(sliceId));
    options.mergeQueue.on('landed', (landed) => recordLanded(conn, this.now, landed));
    this.handlers = {
      'pipeline.build': (input) => Promise.resolve(input.target === 'slice' ? this.build(input.sliceId, input.whenReady === true) : this.buildReady(input.milestoneId)),
      'pipeline.stop': async (input) => {
        const sliceId = input.target === 'slice' ? input.sliceId : this.sliceOfRun(input.runId);
        const unqueue = () => this.conn.transaction(() => writeMove(this.conn, { sliceId, event: 'unqueued', from: 'queued', to: 'planned', at: this.now() }));
        await (input.target === 'slice' && input.unqueue ? unqueue() : this.stop(sliceId));
        return DONE;
      },
      'pipeline.retry': (input) => {
        if (input.target === 'milestone') this.retryMilestone(input.milestoneId);
        else this.retry(input.target === 'slice' ? input.sliceId : this.sliceOfRun(input.runId));
        return Promise.resolve(DONE);
      },
      'pipeline.putBack': async ({ sliceId, reason }) => (await this.putBack(sliceId, reason), DONE),
      'pipeline.revert': ({ sliceId }) => Promise.resolve({ sliceId: addRevertSlice(conn, this.now, sliceId) }),
      'pipeline.resolve': async (input) => {
        if (input.of === 'gate') {
          this.runner.resolveGate(input.sliceId, input.approve, input.note);
          this.drive(input.sliceId);
        } else if (input.settle === 'retry') this.retry(input.sliceId);
        else if (input.settle === 'accept') this.accept(input.sliceId);
        else await this.putBack(input.sliceId, 'The owner put it back');
        return DONE;
      },
      'release.decide': ({ milestoneId, decision, note }) => {
        const releaseId = this.releases.decide(milestoneId, decision, note);
        if (releaseId) this.driveRelease(releaseId);
        return Promise.resolve(DONE);
      },
    };
  }

  /** Once, when the engine starts and before anything is driven: dispatches the old engine left running end as interrupted, and worktrees are tidied. */
  async recover(): Promise<void> {
    reconcileAfterRestart(this.conn, this.now());
    await this.options.worktrees.recover();
  }

  /** Once the host has sent both its workflows and its quota (and again each time either arrives), everything waiting on them goes on. */
  resume(): void {
    const availability = availabilityOf(this.options.snapshots(), this.now());
    if (this.closed || !availability) return;
    // Slices held on a quota that a slot can run again go on by themselves, as a carry-on takes them (driven below).
    const workflows = this.options.snapshots().workflows?.workflows ?? [];
    this.lift(({ id, slug }) => {
      const rt = this.runtime.load(id);
      return (rt ? routeHold(this.conn, rt, availability) : startHold(workflows.find((each) => each.slug === slug), slug, availability)) === null;
    });
    this.options.mergeQueue.resume();
    for (const sliceId of this.runtime.activeSlices()) this.drive(sliceId);
    // A release v2 left `ready`, `releasing` or `failed` has no run to drive on.
    for (const { id, state } of this.releases.open()) {
      if (state === 'pending') this.prepareRelease(id);
      else if (state === 'running' || state === 'awaiting_gate') this.driveRelease(id);
    }
    this.pump();
  }

  /** The owner carries on past a quota limit: slices waiting on `subscriptionId`'s usage (or any, when absent) go on. */
  carryOn(subscriptionId?: string): void {
    for (const { id } of this.lift(({ detail }) => subscriptionId === undefined || runnersOf(detail).includes(subscriptionId))) this.drive(id);
    this.pump();
  }

  /** Lifts the quota holds `freeable` picks: one held at preflight is still queued, for `pump` to start; answers those held mid-run, to drive on. */
  private lift(freeable: (held: OnUsage) => boolean): OnUsage[] {
    const freed = (this.conn.prepare(ON_USAGE).all() as OnUsage[]).filter(freeable);
    if (freed.length === 0) return [];
    return this.conn.transaction(() => freed.filter(({ id }) => writeMove(this.conn, { sliceId: id, event: 'carry_on', at: this.now(), hold: null }) !== 'queued'));
  }

  /** Stops driving: retry timers are cancelled and dispatches in flight end as interrupted (as a restart ends them: no failure counted,
   * run again by the next engine), then their settling and their adapters' ending are awaited. */
  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const { id } of new EfficiencyStore(this.conn).findStaleDispatches(Number.MAX_SAFE_INTEGER)) {
      this.runner.interrupt(id, 'The engine stopped while this step ran');
      this.releases.interrupt(id, 'The engine stopped while this step ran');
    }
    while (this.driving.size > 0) await Promise.allSettled([...this.driving.values()]);
    await this.options.settled();
  }

  private build(sliceId: SliceId, whenReady: boolean): { queued: SliceId[] } {
    this.conn.transaction(() => {
      const waiting = (this.conn.prepare(UNMET_DEPENDENCIES).all(sliceId) as { id: string }[]).map(({ id }) => id);
      if (waiting.length > 0 && !whenReady) throw new Error(`Slice ${sliceId} waits on ${waiting.join(', ')}: build it when they are done`);
      this.enqueue([sliceId]);
    });
    this.pump();
    return { queued: [sliceId] };
  }

  private buildReady(milestoneId: string | undefined): { queued: SliceId[] } {
    const queued = this.conn.transaction(() => {
      const ready = milestoneId === undefined ? this.conn.prepare(READY_ALL).all() : this.conn.prepare(PLANNED_IN).all(milestoneId);
      const ids = (ready as { id: SliceId }[]).map(({ id }) => id);
      this.enqueue(ids);
      return ids;
    });
    this.pump();
    return { queued };
  }

  /** Queues planned slices at the back of the queue, in the order given; inside the caller's transaction. */
  private enqueue(sliceIds: readonly string[]): void {
    let place = (this.conn.prepare(NEXT_PLACE).get() as { n: number }).n;
    for (const sliceId of sliceIds) {
      writeMove(this.conn, { sliceId, event: 'queued', from: 'planned', to: 'queued', at: this.now() });
      this.conn.prepare(QUEUE_PLACE).run(place++, sliceId);
    }
  }

  /** Aborts the slice's dispatch and holds it as stopped once that has settled; only a slice being built stops. */
  private async stop(sliceId: string): Promise<void> {
    this.building(sliceId);
    await this.halt(sliceId, () => {
      const rt = this.building(sliceId);
      const at = this.now();
      // Its merge place goes too, so the slices behind it in the merge queue land.
      this.runtime.saveCounters(sliceId, { ...rt, nextRetryAt: null, mergeQueueSeq: null }, at);
      writeMove(this.conn, { sliceId, event: 'stopped', at, runId: rt.runId, hold: { code: 'stopped', reason: 'Stopped by the owner' } });
    });
    this.options.mergeQueue.resume();
    this.pump();
  }

  /** Aborts the slice's dispatch, ends its run and puts it back to planned, freeing its queue and merge places and its worktree. */
  private async putBack(sliceId: string, reason: string): Promise<void> {
    const runId = await this.halt(sliceId, () => {
      const at = this.now();
      const run = this.runtime.load(sliceId)?.runId ?? null;
      writeMove(this.conn, { sliceId, event: 'put_back', to: 'planned', step: null, hold: null, runId: run, at, data: { reason } });
      if (run === null) return null;
      this.conn.prepare(STOP_RUN).run(at, run);
      this.conn.prepare(FORGET_RUNTIME).run(sliceId);
      this.conn.changed('runs', run);
      return run;
    });
    if (runId !== null) await this.options.worktrees.removeForRun(runId);
    this.options.mergeQueue.resume();
    this.pump();
  }

  /** Keeps the slice from being driven or started while its dispatch ends as interrupted (no failure counted) and its adapter's call ends, then writes `settle` in one transaction. */
  private async halt<T>(sliceId: string, settle: () => T): Promise<T> {
    this.halting.add(sliceId);
    try {
      clearTimeout(this.timers.get(sliceId));
      this.timers.delete(sliceId);
      for (const { id } of this.conn.prepare(RUNNING_OF_SLICE).all(sliceId) as { id: string }[]) this.runner.interrupt(id, 'Stopped by the owner');
      for (let work = this.driving.get(sliceId); work; work = this.driving.get(sliceId)) await work;
      await this.options.settled(sliceId);
      return this.conn.transaction(settle);
    } finally {
      this.halting.delete(sliceId);
    }
  }

  /** Clears the slice's hold and any retry backoff, and drives it (or, still queued, lets it start). */
  private retry(sliceId: string): void {
    const state = this.conn.transaction(() => {
      const at = this.now();
      // Never started (held at preflight): only a queued slice; else only one being built.
      if (!this.runtime.load(sliceId)) return writeMove(this.conn, { sliceId, event: 'retry', from: 'queued', at, hold: null });
      const rt = this.building(sliceId);
      this.runtime.saveCounters(sliceId, { ...rt, nextRetryAt: null }, at);
      return writeMove(this.conn, { sliceId, event: 'retry', at, runId: rt.runId, hold: null });
    });
    if (state === 'queued') this.pump();
    else this.drive(sliceId);
  }

  /** Retries the milestone's held release, and every held slice in it. */
  private retryMilestone(milestoneId: string): void {
    const releaseId = this.releases.retryHeld(milestoneId);
    if (releaseId) this.driveRelease(releaseId);
    for (const { id } of this.conn.prepare(HELD_IN).all(milestoneId) as { id: string }[]) this.retry(id);
  }

  /** The owner accepts the held step as it is: the slice moves past it, completing when it was the last. */
  private accept(sliceId: string): void {
    this.conn.transaction(() => {
      const rt = this.runtime.load(sliceId);
      if (!rt || rt.hold === null || rt.hold.code === 'waiting_owner') throw new Error(`Slice ${sliceId} is not held at a step`);
      const current = rt.workflow.steps.find((step) => step.step_name === rt.currentStep);
      if (current?.step_type === 'merge') throw new Error('A merge cannot be accepted without landing: retry it or put the slice back');
      const at = this.now();
      const next = stepAfter(rt.workflow, rt.currentStep);
      this.runtime.saveCounters(sliceId, { ...rt, retryCount: 0, nextRetryAt: null, mergeQueueSeq: null }, at);
      if (next === null) this.runtime.endRun(rt.runId, 'completed', at);
      writeMove(this.conn, { sliceId, event: 'accepted', to: next === null ? 'completed' : 'active', step: next, hold: null, runId: rt.runId, at });
    });
    this.drive(sliceId);
  }

  /** The runtime of a slice being built (started, and neither finished nor put back); throws for any other. */
  private building(sliceId: string): SliceRuntime {
    const rt = this.runtime.load(sliceId);
    if (!rt || rt.state !== 'active') throw new Error(`Slice ${sliceId} is not being built`);
    return rt;
  }

  private sliceOfRun(runId: string): string {
    const row = this.conn.prepare(SLICE_OF_RUN).get(runId) as { sliceId: string | null } | undefined;
    if (!row?.sliceId) throw new Error(`Run ${runId} builds no slice`);
    return row.sliceId;
  }

  /** Starts queued slices whose dependencies are done, in queue order, while fewer than `BUILDING_AT_ONCE` are being built. */
  private pump(): void {
    const workflows = this.options.snapshots().workflows?.workflows;
    const availability = availabilityOf(this.options.snapshots(), this.now());
    if (this.closed || !workflows || !availability) return;
    const room = BUILDING_AT_ONCE - (this.conn.prepare(BUILDING).get() as { n: number }).n;
    if (room <= 0) return;
    let held = false;
    for (const { id, slug } of this.conn.prepare(STARTABLE).all(room) as { id: string; slug: string }[]) {
      if (this.halting.has(id)) continue;
      const workflow = workflows.find((candidate) => candidate.slug === slug);
      const hold = startHold(workflow, slug, availability);
      held ||= hold !== null;
      if (hold) this.conn.transaction(() => writeMove(this.conn, { sliceId: id, event: 'hold', at: this.now(), hold }));
      else if (workflow) {
        this.runner.start(id, workflow);
        this.drive(id);
      }
    }
    // A held slice leaves the queue: those behind it start in its place.
    if (held) this.pump();
  }

  private drive(sliceId: string): void {
    if (this.halting.has(sliceId)) return;
    this.run(sliceId, () => this.advance(sliceId));
  }

  private driveRelease(releaseId: string): void {
    this.run(`release:${releaseId}`, () => this.releases.advance(releaseId, () => !this.closed));
  }

  /** Runs `work` under `key` unless it is already running, in which case it runs once more after. */
  private run(key: string, work: () => Promise<void>): void {
    if (this.closed) return;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (this.driving.has(key)) {
      this.again.add(key);
      return;
    }
    const running = work().catch(fail(`driving ${key}`)).finally(() => {
      this.driving.delete(key);
      if (!this.again.delete(key)) this.pump();
      else if (!key.startsWith('release:')) this.drive(key);
      else this.driveRelease(key.slice('release:'.length));
    });
    this.driving.set(key, running);
  }

  /** Advances the slice one dispatch at a time until it waits, is held or is done; a backoff wakes it again. Nothing is dispatched before
   * the host's snapshots are in (`resume` drives it then), nor on a model step no slot can run now, which holds it as the router says.
   * One the owner completed (accepted, or passed at its gate) needs neither. */
  private async advance(sliceId: string): Promise<void> {
    while (!this.closed && !this.halting.has(sliceId)) {
      if (this.runtime.load(sliceId)?.state === 'completed') return this.completed(sliceId);
      const availability = availabilityOf(this.options.snapshots(), this.now());
      if (!availability || this.heldOnRoute(sliceId, availability)) return;
      const result = await this.runner.advance(sliceId);
      if (result.status === 'progressed') continue;
      if (result.status === 'waiting' && result.until !== null && !this.closed) {
        this.timers.set(sliceId, setTimeout(() => this.drive(sliceId), Math.max(0, result.until - this.now())));
      }
      if (result.status === 'done') await this.completed(sliceId);
      return;
    }
  }

  private heldOnRoute(sliceId: string, availability: Availability): boolean {
    const rt = this.runtime.load(sliceId);
    if (!rt || rt.state !== 'active' || rt.hold !== null) return false;
    const hold = routeHold(this.conn, rt, availability);
    if (hold) this.conn.transaction(() => writeMove(this.conn, { sliceId, event: 'hold', runId: rt.runId, at: this.now(), hold }));
    return hold !== null;
  }

  /** A slice is done: its worktree goes, and when it was its milestone's last, the milestone's release is prepared. */
  private async completed(sliceId: string): Promise<void> {
    const releaseId = this.releases.sliceDone(sliceId);
    const runId = this.runtime.load(sliceId)?.runId;
    if (runId) await this.options.worktrees.removeForRun(runId);
    if (releaseId) this.prepareRelease(releaseId);
  }

  /** Opens the release's run on the project's release workflow, once the host has sent it, and drives it. */
  private prepareRelease(releaseId: string): void {
    if (this.releases.prepare(releaseId)) this.driveRelease(releaseId);
  }
}
