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
import { applyImageOverrides, computePublishPlan, type GateFacts, type ImageOverrides, type PublishPlan } from './publish-plan';
import { PUBLISH_ADAPTER, ReleaseStore, type ReleasePatch, type ReleaseRow, type StepAttempt } from './store';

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
  notes(context: ReleaseStepContext): Promise<{ readonly notes: string; readonly version: string; readonly baseVersion?: string }>;
  /** A `command` step other than the publish (`verify`, `post_release_verify`): resolves when its check passes. */
  check(context: ReleaseStepContext): Promise<void>;
  /** The one `release-publish` step, through the project's chosen target. */
  readonly publish: PublishAdapter;
  /**
   * What the gate needs to plan a release's images (`computePublishPlan`): the release's pinned deployment, its head commit,
   * the files changed since `baseCommitId` and a registry probe; null when the deployment pushes no companion images.
   */
  prepareGate?(release: ReleaseRow, baseCommitId: string | null): Promise<GateFacts | null>;
}

export interface ReleaseRunnerOptions {
  readonly conn: SqlConnection;
  readonly adapters: ReleaseAdapters;
  readonly now?: () => number;
  /** Told once, right after the transaction that releases a release commits, with the release as released and the milestones it finished. */
  readonly onReleased?: (release: ReleaseRow, milestoneIds: readonly string[]) => void;
  /**
   * Run synchronously inside the transaction that holds a release, so the hold and its report to Lead commit or fail together;
   * answers the session to wake (`onMail`) once that commits, or null when nobody is to be told.
   */
  readonly mailHold?: (release: ReleaseRow, at: number) => string | null;
  /** Told right after a hold commits, with the session `mailHold` reported it to. */
  readonly onMail?: (sessionId: string) => void;
}

/** Where a release stands after one `advance`. `waiting`: at its gate, for the owner's go. */
export type ReleaseAdvance = { readonly status: 'progressed' | 'waiting' | 'held' | 'done' };

/** A plan of a release's images, with the basis it was computed on (`ReleaseRunner.planBasis`). */
interface PlannedImages {
  readonly plan: PublishPlan | null;
  readonly basis: string;
}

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
    if (step.step_type === 'gate') return this.enterGate(release, runId, step, attempts.get(step.step_name));
    return (await this.dispatch(release, runId, step, attempts.get(step.step_name))) ? { status: 'progressed' } : { status: 'waiting' };
  }

  /**
   * The owner's answer at the gate of the open release `ref` (its id, or legacy the milestone it was made for): `go` passes it (and forgets any "Not yet"),
   * first laying the owner's `imageOverrides` over which images it pushes, all in one transaction;
   * `notYet` leaves it waiting, recording the answer and the owner's optional note; `dismiss` drops a release not being
   * published (`ReleaseStore.dismiss`).
   */
  decide(ref: string, decision: 'go' | 'notYet' | 'dismiss', note?: string, imageOverrides?: ImageOverrides): void {
    this.conn.transaction(() => {
      if (decision === 'dismiss') {
        this.store.dismiss(ref, this.now());
        return;
      }
      const release = this.waitingAtGate(ref);
      if (decision === 'notYet') this.store.markNotYet(release.id, note ?? null, this.now());
      else this.passGate(release, imageOverrides);
    });
  }

  /** The open release `ref` names, waiting at its gate with its run; throws when there is none. */
  private waitingAtGate(ref: string): ReleaseRow & { readonly runId: string; readonly workflow: Workflow } {
    const releaseId = this.store.openFor(ref);
    const release = releaseId === null ? undefined : this.store.load(releaseId);
    if (!release || release.state !== 'awaiting_gate' || release.runId === null || release.workflow === null) {
      throw new Error(`${ref} has no release waiting at its gate`);
    }
    return { ...release, runId: release.runId, workflow: release.workflow };
  }

  /** Passes the gate: the owner's image choices first, then the gate's own dispatch, and the release runs on. Inside the decision's transaction. */
  private passGate(release: ReleaseRow & { readonly runId: string; readonly workflow: Workflow }, imageOverrides: ImageOverrides | undefined): void {
    const at = this.now();
    const attempts = this.store.attempts(release.runId);
    const gate = nextStep(release.workflow, attempts);
    if (gate?.step_type !== 'gate') throw new Error(`Release ${release.id} is not at a gate`);
    if (imageOverrides !== undefined && Object.keys(imageOverrides).length > 0) this.store.applyImageOverrides(release.id, imageOverrides, at);
    if (this.needsProbe(release.id)) throw new Error(`Release ${release.id} has companion images not yet checked: ask to reprobe it first`);
    // An earlier attempt is a gate that could not be prepared (`holdAtGate`).
    const attempt = (attempts.get(gate.step_name)?.attempt ?? 0) + 1;
    this.store.finishDispatch(release.id, this.store.openDispatch(release.id, release.runId, gate, attempt, at), 'succeeded', null, at);
    this.store.clearNotYet(release.id, at);
    // The recipe stays pinned: it is the one the plan the owner just passed was made for.
    this.store.setState(release.id, 'running', at);
  }

  /** The owner chooses which companion images the open release `ref` pushes (`ReleaseStore.applyImageOverrides`); its id. */
  setImages(ref: string, imageOverrides: ImageOverrides): string {
    return this.conn.transaction(() => this.store.applyImageOverrides(ref, imageOverrides, this.now()));
  }

  /**
   * Whether the release may have companion images its gate has not planned (a recipe saved or reset since dropped the plan): it cannot go,
   * nor go by itself, until they are probed. Always false for a host with no gate to plan by.
   */
  needsProbe(releaseId: string): boolean {
    return this.options.adapters.prepareGate !== undefined && this.store.publishPlan(releaseId) === null && this.store.mayHaveCompanions(releaseId);
  }

  /**
   * Asks the registry again about the images of the release `ref` waiting at its gate or held, keeping the owner's choices;
   * its id. Refused when the recipe or the owner's choices change while the registry is being asked, so a stale plan is never saved over them.
   */
  async reprobe(ref: string): Promise<string> {
    const releaseId = this.store.openFor(ref);
    const release = releaseId === null ? undefined : this.store.load(releaseId);
    if (!release || (release.state !== 'awaiting_gate' && release.state !== 'held')) throw new Error(`${ref} has no release at its gate or held to probe`);
    return this.exclusively(release.id, async () => {
      const planned = await this.planOf(release);
      this.conn.transaction(() => {
        this.assertPlanCurrent(release.id, planned);
        if (planned.plan !== null) this.store.savePublishPlan(release.id, planned.plan, this.now());
      });
      return release.id;
    });
  }

  /**
   * The owner's retry of a held release: it runs again from the step that failed, with that step's full retry budget.
   * A release not yet publishing to git or the registry takes the project's current recipe and main head afresh, and its
   * images are planned again for them before it publishes.
   */
  async retry(releaseId: string): Promise<void> {
    if (this.load(releaseId).state !== 'held') throw new Error(`Release ${releaseId} is not held`);
    const unresolved = await this.exclusively(releaseId, async () => {
      this.conn.transaction(() => this.store.unpinForRetry(releaseId, this.now()));
      const frozen = ['git', 'push'].includes(this.load(releaseId).publishPhase ?? '');
      const planned = frozen ? null : await this.planOf(this.load(releaseId));
      return this.conn.transaction(() => {
        if (this.load(releaseId).state !== 'held') throw new Error(`Release ${releaseId} is no longer held`);
        const at = this.now();
        if (planned !== null) {
          this.assertPlanCurrent(releaseId, planned);
          if (planned.plan !== null) this.store.savePublishPlan(releaseId, planned.plan, at);
        }
        // The gate already passed, so nothing else would stop a publish that silently drops an image whose registry could not be asked.
        const unasked = planned?.plan ? this.unresolvedProbes(releaseId, planned.plan) : [];
        if (unasked.length === 0) this.store.setState(releaseId, 'running', at);
        return unasked;
      });
    });
    if (unresolved.length > 0) {
      throw new Error(`Release ${releaseId} stays held: the registry could not be asked about ${unresolved.join(', ')}. Reprobe it, or choose whether to publish each image, then retry`);
    }
  }

  /** The labels of the images whose registry could not be asked and which the owner has not yet chosen to publish or leave out. */
  private unresolvedProbes(releaseId: string, plan: PublishPlan): string[] {
    const chosen = this.store.publishOverrides(releaseId);
    return plan.items.filter((item) => item.probeStatus === 'error' && !Object.hasOwn(chosen, item.id)).map((item) => item.label);
  }

  /** Runs `work` as the only thing happening to the release: `advance` waits meanwhile, and a second claim is refused. */
  private async exclusively<T>(releaseId: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(releaseId)) throw new Error(`Release ${releaseId} is busy: try again in a moment`);
    this.busy.add(releaseId);
    try {
      return await work();
    } finally {
      this.busy.delete(releaseId);
    }
  }

  private assertPlanCurrent(releaseId: string, { basis }: PlannedImages): void {
    if (this.planBasis(releaseId) !== basis) throw new Error(`Release ${releaseId} changed while its images were being checked: reprobe it again`);
  }

  /** The owner's edit of the open release's notes (they then stay theirs). */
  editNotes(ref: string, notes: string): void {
    this.conn.transaction(() => this.store.editNotes(ref, notes, this.now()));
  }

  /** The owner's choice of the open release's version (`ReleaseStore.setVersion`). */
  setVersion(ref: string, version: string): void {
    this.conn.transaction(() => this.store.setVersion(ref, version, this.now()));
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

  /** What a plan is only good for: the version it tags, the recipe the release pins and the owner's image choices, as they stood when it was computed. */
  private planBasis(releaseId: string): string {
    return JSON.stringify([this.store.load(releaseId)?.version, this.store.pinnedTarget(releaseId), this.store.publishOverrides(releaseId)]);
  }

  /**
   * Which images the release would push, judged afresh (null when the host has no gate to judge by or the deployment has no
   * companions), with the basis it was judged on. The basis is read as soon as the gate has pinned the recipe, before the
   * slow registry questions, so a change made while they are asked shows.
   */
  private async planOf(release: ReleaseRow): Promise<PlannedImages> {
    const { prepareGate } = this.options.adapters;
    const none = (): PlannedImages => ({ plan: null, basis: this.planBasis(release.id) });
    if (!prepareGate || release.version === null) return none();
    const baseCommitId = this.store.lastShippedCommit();
    const facts = await prepareGate(release, baseCommitId);
    // Read again with the basis: the owner may have chosen another version while the gate was asked.
    const version = this.store.load(release.id)?.version ?? release.version;
    const basis = this.planBasis(release.id);
    if (facts === null) return { plan: null, basis };
    const companions = 'registry' in facts.target ? facts.target.companions ?? [] : [];
    const baseCommitByCompanion = this.store.lastPushedCommits(companions.map(({ id }) => id));
    const plan = await computePublishPlan({
      ...facts, version, baseCommitId, baseCommitByCompanion, overrides: this.store.publishOverrides(release.id), now: this.now(),
    });
    return { plan, basis };
  }

  /**
   * Brings the release to its gate with the plan of its images (computed first, outside any transaction), inside one transaction.
   * A plan that cannot be made (an unreadable pinned target, say) holds the release: no dispatch is open for the watchdog to
   * settle, so it would otherwise stay `running` with nobody told.
   */
  private async enterGate(release: ReleaseRow, runId: string, step: WorkflowStep, latest: StepAttempt | undefined): Promise<ReleaseAdvance> {
    if (release.state === 'awaiting_gate') return { status: 'waiting' };
    this.busy.add(release.id);
    try {
      const planned = await this.planOf(release).catch((error: unknown) => ({ error: message(error) }));
      // An abort deleted the release while its images were being checked.
      if (this.store.load(release.id) === undefined) return { status: 'waiting' };
      if ('error' in planned) return this.holdAtGate(release.id, runId, step, latest, planned);
      const { plan } = planned;
      const at = this.now();
      this.conn.transaction(() => {
        this.store.setState(release.id, 'awaiting_gate', at);
        if (plan !== null) {
          const latest = this.store.publishOverrides(release.id);
          const known = new Set(plan.items.map((item) => item.id));
          const kept = Object.fromEntries(Object.entries(latest).filter(([id]) => known.has(id)));
          this.store.savePublishPlan(release.id, applyImageOverrides(plan, kept), at);
        }
      });
      return { status: 'waiting' };
    } finally {
      this.busy.delete(release.id);
    }
  }

  /** Records the gate's failed preparation as an attempt of its own and holds the release at once, whatever the step's retries, together. */
  private holdAtGate(releaseId: string, runId: string, step: WorkflowStep, latest: StepAttempt | undefined, failed: { readonly error: string }): ReleaseAdvance {
    const mailed = this.conn.transaction(() => {
      const dispatchId = this.store.openDispatch(releaseId, runId, step, (latest?.attempt ?? 0) + 1, this.now());
      return this.settle(releaseId, step, dispatchId, step.max_retries, failed);
    });
    if (mailed !== null) this.options.onMail?.(mailed);
    return { status: 'held' };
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
      if (held !== null) this.options.onMail?.(held);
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
   * Answers whom it mailed the hold to, else null.
   */
  private settle(releaseId: string, step: WorkflowStep, dispatchId: string, failures: number, result: { done: ReleasePatch } | { error: string }): string | null {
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
    return this.options.mailHold?.(this.load(releaseId), at) ?? null;
  }
}
