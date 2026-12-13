// The built-in `release` workflow run over one milestone release: `release_notes` -> `verify` -> `release_gate` ->
// `publish` -> optional `post_release_verify`, then the milestone's completed slices move to `released` in the same
// transaction that ends the run. Which steps are done is read from the run's dispatches, so a restart resumes at the
// first step without a success. An attempt a crash cut short (`reconcileAfterRestart` ends it `interrupted`) runs
// again as a new attempt not charged to the step's retries, under the release's `idempotency_key`, so a publish is
// never repeated.
import type { Workflow, WorkflowStep } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { RuntimeStore } from '../pipeline/runtime';
import type { PublishAdapter } from './publish';
import { ReleaseStore, type ReleasePatch, type ReleaseRow, type StepAttempt } from './store';

/** What a release step adapter is given for one dispatch. */
export interface ReleaseStepContext {
  readonly releaseId: string;
  readonly runId: string;
  readonly dispatchId: string;
  readonly step: WorkflowStep;
  readonly attempt: number;
  /** Aborted when the dispatch is aborted (the watchdog reaped it). */
  readonly signal: AbortSignal;
  /** A sign of life, which keeps the idle watchdog off the dispatch: call it as the step makes progress. */
  heartbeat(): void;
}

/** One adapter per kind of release step; a step that fails rejects with why. */
export interface ReleaseAdapters {
  /** The `agent` step (`release_notes`): the notes, and the version they release. */
  notes(context: ReleaseStepContext): Promise<{ readonly notes: string; readonly version: string }>;
  /** A `command` step other than the publish (`verify`, `post_release_verify`): resolves when its check passes. */
  check(context: ReleaseStepContext): Promise<void>;
  /** The one `release-publish` step, through the project's chosen target. */
  readonly publish: PublishAdapter;
}

export interface ReleaseRunnerOptions {
  readonly conn: SqlConnection;
  readonly adapters: ReleaseAdapters;
  readonly now?: () => number;
  /** Told once, right after the transaction that releases a release commits, with the release as released and the milestones it finished. */
  readonly onReleased?: (release: ReleaseRow, milestoneIds: readonly string[]) => void;
  /** Told once, right after the transaction that brings a release to its gate or holds it commits, with when that was. */
  readonly onStateChange?: (release: ReleaseRow, state: 'awaiting_gate' | 'held', at: number) => void;
}

/** Where a release stands after one `advance`. `waiting`: at its gate, for the owner's go. */
export type ReleaseAdvance = { readonly status: 'progressed' | 'waiting' | 'held' | 'done' };

const PUBLISH_ADAPTER = 'release-publish';

/** The first enabled step the run has not yet passed, or undefined when every step has. */
function nextStep(workflow: Workflow, attempts: ReadonlyMap<string, StepAttempt>): WorkflowStep | undefined {
  return workflow.steps.find((step) => step.enabled && attempts.get(step.step_name)?.outcome !== 'succeeded');
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class ReleaseRunner {
  private readonly conn: SqlConnection;
  private readonly store: ReleaseStore;
  /** The dispatch heartbeat the watchdog reads, shared with the slice pipeline. */
  private readonly runtime: RuntimeStore;
  private readonly now: () => number;
  private readonly inflight = new Map<string, AbortController>();
  /** Releases with a dispatch awaiting its adapter: a second `advance` waits rather than dispatching twice. */
  private readonly busy = new Set<string>();
  /** Dispatches being interrupted (the engine drains), with why: they end `interrupted`, never failed. */
  private readonly interrupting = new Map<string, string>();

  constructor(private readonly options: ReleaseRunnerOptions) {
    this.conn = options.conn;
    this.store = new ReleaseStore(options.conn);
    this.runtime = new RuntimeStore(options.conn);
    this.now = options.now ?? Date.now;
  }

  /** Opens the release's run on a snapshot of `workflow`; a release whose run is already open keeps it. */
  start(releaseId: string, workflow: Workflow): void {
    if (workflow.kind !== 'release') throw new Error(`Workflow ${workflow.slug} is not a release workflow`);
    this.conn.transaction(() => {
      const release = this.load(releaseId);
      if (release.state === 'released' || release.runId !== null) return;
      this.store.openRun(release, workflow, this.now());
    });
  }

  /** Advances the release until it waits at its gate, is held or is released. */
  async run(releaseId: string): Promise<ReleaseAdvance> {
    for (;;) {
      const result = await this.advance(releaseId);
      if (result.status !== 'progressed') return result;
    }
  }

  /** Runs at most one dispatch of the release's next step, or releases it once every step has passed. */
  async advance(releaseId: string): Promise<ReleaseAdvance> {
    if (this.busy.has(releaseId)) return { status: 'waiting' };
    const release = this.load(releaseId);
    if (release.state === 'released') return { status: 'done' };
    if (release.state === 'held') return { status: 'held' };
    const { runId, workflow } = release;
    if (runId === null || workflow === null) throw new Error(`Release ${releaseId} has not been started`);
    const attempts = this.store.attempts(runId);
    const step = nextStep(workflow, attempts);
    if (!step) {
      const finished = this.conn.transaction(() => this.store.release(release, runId, this.now()));
      this.options.onReleased?.(this.load(releaseId), finished);
      return { status: 'done' };
    }
    if (step.step_type === 'gate') return this.enterGate(release);
    return (await this.dispatch(release, runId, step, attempts.get(step.step_name))) ? { status: 'progressed' } : { status: 'waiting' };
  }

  /**
   * The owner's answer at the gate of the open release `ref` (its id, or legacy the milestone it was made for): `go` passes it (and forgets any "Not yet");
   * `notYet` leaves it waiting, recording the answer and the owner's optional note; `dismiss` drops a release not being
   * published (`ReleaseStore.dismiss`).
   */
  decide(ref: string, decision: 'go' | 'notYet' | 'dismiss', note?: string): void {
    this.conn.transaction(() => {
      if (decision === 'dismiss') {
        this.store.dismiss(ref, this.now());
        return;
      }
      const releaseId = this.store.openFor(ref);
      const release = releaseId === null ? undefined : this.store.load(releaseId);
      if (!release || release.state !== 'awaiting_gate' || release.runId === null || release.workflow === null) {
        throw new Error(`${ref} has no release waiting at its gate`);
      }
      const at = this.now();
      if (decision === 'notYet') {
        this.store.markNotYet(release.id, note ?? null, at);
        return;
      }
      const gate = nextStep(release.workflow, this.store.attempts(release.runId));
      if (gate?.step_type !== 'gate') throw new Error(`Release ${release.id} is not at a gate`);
      this.store.finishDispatch(release.id, this.store.openDispatch(release.id, release.runId, gate, 1, at), 'succeeded', null, at);
      this.store.clearNotYet(release.id, at);
      this.store.unpinBeforePublish(release.id, at, false);
      this.store.setState(release.id, 'running', at);
    });
  }

  /** The owner's retry of a held release: it runs again from the step that failed, with that step's full retry budget.
   * A release not yet publishing to git or the registry takes the project's current recipe and main head afresh. */
  retry(releaseId: string): void {
    this.conn.transaction(() => {
      if (this.load(releaseId).state !== 'held') throw new Error(`Release ${releaseId} is not held`);
      const at = this.now();
      this.store.unpinBeforePublish(releaseId, at, true);
      this.store.setState(releaseId, 'running', at);
    });
  }

  /** The owner's edit of the open release's notes (they then stay theirs). */
  editNotes(ref: string, notes: string): void {
    this.conn.transaction(() => this.store.editNotes(ref, notes, this.now()));
  }

  /**
   * The owner aborts the open release `ref` before its publish reaches git or the registry (`ReleaseStore.abort`): its
   * slices are unpinned and any step in flight is cancelled. Answers the aborted release's id.
   */
  abortRelease(ref: string): string {
    const { id, dispatchIds } = this.conn.transaction(() => this.store.abort(ref, this.now()));
    for (const dispatchId of dispatchIds) this.abort(dispatchId, 'The owner aborted the release');
    return id;
  }

  /** Aborts a dispatch in flight; its step settles as a failure. */
  abort(dispatchId: string, reason: string): void {
    this.inflight.get(dispatchId)?.abort(new Error(reason));
  }

  /**
   * Ends a dispatch in flight as `interrupted`, as a restart does: not charged to the step's retries and never holding
   * the release, so it runs again as a new attempt once the release is driven again. Its `advance` then waits.
   */
  interrupt(dispatchId: string, reason: string): void {
    const controller = this.inflight.get(dispatchId);
    if (!controller) return;
    this.interrupting.set(dispatchId, reason);
    controller.abort(new Error(reason));
  }

  private load(releaseId: string): ReleaseRow {
    const release = this.store.load(releaseId);
    if (!release) throw new Error(`No release ${releaseId}`);
    return release;
  }

  private enterGate(release: ReleaseRow): ReleaseAdvance {
    if (release.state !== 'awaiting_gate') {
      const at = this.now();
      this.conn.transaction(() => this.store.setState(release.id, 'awaiting_gate', at));
      this.options.onStateChange?.(this.load(release.id), 'awaiting_gate', at);
    }
    return { status: 'waiting' };
  }

  /**
   * Runs one attempt of `step`: one still open (never reconciled after a restart) again under its own id, else a new
   * one after `latest`.
   */
  private async dispatch(release: ReleaseRow, runId: string, step: WorkflowStep, latest: StepAttempt | undefined): Promise<boolean> {
    const { attempt, dispatchId } = this.openAttempt(release.id, runId, step, latest);
    this.busy.add(release.id);
    try {
      const heartbeat = (): void => this.runtime.heartbeat(dispatchId, this.now());
      const result = await this.execute(release, { releaseId: release.id, runId, dispatchId, step, attempt, heartbeat });
      if (this.endIfInterrupted(release.id, dispatchId)) return false;
      // An abort deleted the release under this attempt: nothing is left to settle.
      if (this.store.load(release.id) === undefined) return false;
      const held = this.conn.transaction(() => this.settle(release.id, step, dispatchId, latest?.failures ?? 0, result));
      if (held !== null) this.options.onStateChange?.(this.load(release.id), 'held', held);
      return true;
    } finally {
      this.interrupting.delete(dispatchId);
      this.busy.delete(release.id);
    }
  }

  /** The attempt `dispatch` runs: `latest` again when still open, else a new dispatch numbered after it. */
  private openAttempt(releaseId: string, runId: string, step: WorkflowStep, latest: StepAttempt | undefined): { attempt: number; dispatchId: string } {
    if (latest?.outcome === null) return { attempt: latest.attempt, dispatchId: latest.id };
    const attempt = (latest?.attempt ?? 0) + 1;
    return { attempt, dispatchId: this.conn.transaction(() => this.store.openDispatch(releaseId, runId, step, attempt, this.now())) };
  }

  /** Ends `dispatchId` as `interrupted` when `interrupt` asked for it; answers whether it did. */
  private endIfInterrupted(releaseId: string, dispatchId: string): boolean {
    const reason = this.interrupting.get(dispatchId);
    if (reason === undefined) return false;
    this.conn.transaction(() => {
      if (this.runtime.endDispatches([dispatchId], 'interrupted', reason, this.now()) === 0) return;
      this.conn.changed('step_dispatches', dispatchId);
      this.conn.changed('releases', releaseId);
    });
    return true;
  }

  /** The step's outcome, or its error; an abort (the watchdog reaped the dispatch) ends it at once as a failure. */
  private async execute(release: ReleaseRow, context: Omit<ReleaseStepContext, 'signal'>): Promise<{ done: ReleasePatch } | { error: string }> {
    const controller = new AbortController();
    this.inflight.set(context.dispatchId, controller);
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason as Error), { once: true });
    });
    const run = this.runStep(release, { ...context, signal: controller.signal });
    void run.catch(() => undefined);
    try {
      return { done: await Promise.race([run, aborted]) };
    } catch (error) {
      return { error: message(error) };
    } finally {
      this.inflight.delete(context.dispatchId);
    }
  }

  private async runStep(release: ReleaseRow, context: ReleaseStepContext): Promise<ReleasePatch> {
    const { step, signal, releaseId, heartbeat } = context;
    if (step.step_type === 'agent') return this.options.adapters.notes(context);
    if (step.step_type !== 'command') throw new Error(`A release workflow cannot run a ${step.step_type} step`);
    if (step.adapter !== PUBLISH_ADAPTER) return this.options.adapters.check(context).then(() => ({}));
    if (release.version === null) throw new Error('The release has no version to publish: its notes step has not named one');
    const request = { idempotencyKey: release.idempotencyKey, version: release.version, notes: release.notes, signal, releaseId, runId: context.runId, heartbeat };
    return this.options.adapters.publish.publish(request);
  }

  /**
   * Records the attempt. A success the watchdog already reaped counts as the failure it recorded; a failure that spends
   * the step's budget (1 + its retries, of `failures` before this one, restarts not counted) holds the release for the
   * owner (`pause_owner`). Each owner retry opens a fresh budget, so the hold falls on every full budget spent.
   * Answers when it held the release, else null.
   */
  private settle(releaseId: string, step: WorkflowStep, dispatchId: string, failures: number, result: { done: ReleasePatch } | { error: string }): number | null {
    const at = this.now();
    const recorded = 'done' in result
      ? this.store.finishDispatch(releaseId, dispatchId, 'succeeded', null, at)
      : this.store.finishDispatch(releaseId, dispatchId, 'failed', result.error, at);
    if (recorded && 'done' in result) {
      this.store.setState(releaseId, 'running', at, result.done);
      return null;
    }
    if ((failures + 1) % (step.max_retries + 1) !== 0) return null;
    this.store.setState(releaseId, 'held', at);
    return at;
  }
}
