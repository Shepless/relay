// Replay A/B tests: one challenger route replayed on 1–3 completed slices, one at a time, each in a throwaway detached
// worktree at the exact commit its own run started from (`build`: built once, never repaired, then checked without
// recording anything on the slice) or landed at (`review`: what it landed reviewed), and compared with the dispatch that
// run recorded (the Control). Nothing new is stored: the run is a `runs` row (`slice_id` NULL, `workflow_kind` 'delivery')
// whose `pipeline_json` holds the workflow it replays and its whole card, which is also drawn in its chat
// (`abtest:<runId>`); each replay is a `step_dispatches` row (`step_name` '<sliceId>:<step>', `workflow_kind` NULL so it
// never ranks with live work) that the watchdog reaps by its deadlines. A restarted engine resumes each open run at its
// first trial not yet ended, keeping those that did.
import {
  ABTEST_MAX_SLICES, estimateCost, isId, withoutRepeatedSlots, type AbTestArm, type AbTestCandidate, type AbTestCard, type AbTestTrial, type DispatchId,
  type ReviewVerdict, type RpcInput, type RpcOutput, type RunId, type SessionId, type SliceId, type StepSlotConfig, type Workflow, type WorkflowStep,
} from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { AcpSession, type AcpSessionOptions, type RelayMcp } from '../acp/session';
import { runnerLaunch, secretEnvFor, type RunnerLaunch } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { changedPaths } from '../git/git';
import type { Worktree, Worktrees } from '../git/worktrees';
import type { PromptAssembler } from '../files/prompt';
import { routeStep } from '../routing/router';
import { effortProblem } from '../tools/host-tools';
import type { HostBridge } from '../tools/preview';
import { ChatReads } from '../views/chat-reads';
import { withLease, type LeaseClient, type Snapshots } from '../views/session';
import type { ResourceBudget } from './containment';
import { availabilityOf, lastWords, promptOf, runCheck, stepTask, turnUsage } from './adapters';
import { keepMail } from './mail';
import { saveNoticeCard } from './notice-card';
import { toEnd, type StepResult } from './runner';
import { RuntimeStore } from './runtime';
import { buildSliceTask } from './slice-prompt';
import { stepIdentity } from './step-prompts';

type StopActor = 'owner' | 'lead' | 'relay';
type Start = Extract<RpcInput<'pipeline.abTest'>, { op: 'start' }>;
type StepName = AbTestCard['stepName'];
type Target = Extract<RpcInput<'pipeline.abTest'>, { op: 'apply' }>['target'];
type RunState = Exclude<AbTestCard['state'], 'running'>;
type Summary = AbTestCard['summary'];
type CostSource = AbTestArm['costSource'];

interface AbTestRunnerOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  /** Each trial's throwaway worktree, made and removed around it; a run's leftovers are removed when it is driven again. */
  readonly worktrees: Pick<Worktrees, 'createReplay' | 'remove' | 'removeForRun' | 'changedFiles'>;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: RelayMcp;
  /** The host's latest pushes: the project's workflows, the subscriptions and the agents. */
  readonly snapshots: () => Snapshots;
  /** Where `apply` reads and saves the workflow it puts the challenger into. */
  readonly bridge: Pick<HostBridge, 'host'>;
  /** The project this engine serves: the one `apply` `project` overrides. */
  readonly projectId: string;
  /** Told once mail for Lead's session is kept, so its wake is queued. */
  readonly onMail: (sessionId: string) => void;
  /** Told once when a runner rejects authentication, so the host can mark its subscription `auth_required`. */
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  /** The project's `records/` folder, where a slice's attached records are named from. */
  readonly recordsDir?: string;
  readonly assemble?: PromptAssembler;
  readonly leases?: LeaseClient;
  readonly now?: () => number;
}

/** `runs.pipeline_json` of an A/B run: the workflow as it stood at start, and the whole card. */
interface Stored { readonly workflow: Workflow; readonly card: AbTestCard }

interface Run { readonly runId: string; readonly sessionId: string | null; readonly stored: Stored; readonly endedAt: number | null }

/** A run driven now: aborted (with why) to stop or drain it, and its dispatch in flight with its own abort, for the watchdog. */
interface Driven {
  readonly abort: AbortController;
  step: { readonly dispatchId: string; readonly abort: AbortController } | null;
  done: Promise<void>;
}

/** A completed or released slice as a trial replays it. */
interface SliceSource {
  readonly sliceId: SliceId; readonly code: string | null; readonly title: string; readonly state: string; readonly milestoneId: string;
  readonly landedFrom: string | null; readonly landedTo: string | null; readonly plan: string;
}

/** One trial's replay, set up: its slice, the challenger's launch, and the throwaway worktree it runs in. */
interface Replay {
  readonly run: Run; readonly step: WorkflowStep; readonly trial: AbTestTrial; readonly slice: SliceSource; readonly launch: RunnerLaunch;
  readonly worktree: Worktree; readonly dispatchId: DispatchId; readonly signal: AbortSignal; readonly onSession: (sessionId: SessionId) => void;
}

/** How a replay ended: `ran` false when it never reached its runner (no commit, no worktree, no runner), so the trial failed. */
interface Replayed { readonly result: StepResult; readonly ran: boolean; readonly sessionId: string | null }

/** One dispatch as an arm reads it: the Control's recorded one, or the Challenger's replay, by the same formula. */
interface ArmRow {
  readonly id: string; readonly seq: number; readonly outcome: string | null; readonly verdict: ReviewVerdict | null;
  readonly summary: string | null; readonly findings: string | null; readonly error: string | null; readonly costUsd: number;
  readonly costSource: CostSource; readonly durationMs: number; readonly sessionId: SessionId | null;
  /** What priced it, for re-estimating a cost the runner did not report. */
  readonly modelId: string | null; readonly inputTokens: number; readonly outputTokens: number;
  readonly cacheReadTokens: number; readonly cacheWriteTokens: number; readonly thoughtTokens: number;
}

/**
 * A Control's cost at today's list price when it was only ever estimated (or predates cost sources), so both arms price alike:
 * early estimates under-priced some models. A reported cost, one with no tokens recorded, and one for a model Relay does not price
 * stand as stored.
 */
function repriced(row: ArmRow): ArmRow {
  if (row.costSource !== 'estimated' && row.costSource !== null) return row;
  if (row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens + row.thoughtTokens === 0) return row;
  const { costUsd, costSource } = estimateCost(row.modelId, row);
  return costSource === 'estimated' ? { ...row, costUsd, costSource } : row;
}

const STOP_REASON: Record<StopActor, string> = { owner: 'Stopped by the owner', lead: 'Stopped by Lead', relay: 'Stopped by Relay' };
const DRAINED = 'The engine stopped while this trial ran';
/** The step type each replayable step must be. */
const STEP_TYPE: Readonly<Record<StepName, WorkflowStep['step_type']>> = { build: 'agent', review: 'review' };
/** At most this many candidates are listed. */
const CANDIDATES_MAX = 20;
/** The card shows at most this much of a summary or error. */
const CARD_TEXT_CHARS = 400;
const OPEN = new Set<AbTestTrial['status']>(['pending', 'running']);

/** A slice's display code (`M1/02`): its milestone's code and its place there, as the roadmap numbers it; null without a milestone code. */
const CODE = `(SELECT m.code FROM milestones AS m WHERE m.id = s.milestone_id) || '/' || printf('%02d', (SELECT count(*) FROM slices AS o
    WHERE o.milestone_id = s.milestone_id AND (o.position < s.position OR (o.position = s.position AND o.id <= s.id))))`;
const SLICE = `SELECT s.id AS sliceId, ${CODE} AS code, s.title, s.state, s.milestone_id AS milestoneId, s.landed_from AS landedFrom,
    s.landed_to AS landedTo, s.spec_markdown AS plan FROM slices AS s WHERE s.id = ?`;
/** A dispatch of the slice's latest run that stands as the Control of step `?2` (a review must have given a verdict). */
const HAS_CONTROL = `EXISTS (SELECT 1 FROM step_dispatches AS d WHERE d.run_id = (SELECT r.id FROM runs AS r WHERE r.slice_id = s.id ORDER BY r.created_at DESC LIMIT 1)
    AND d.step_name = ?2 AND d.outcome IN ('succeeded', 'failed') AND (?2 = 'build' OR d.verdict IS NOT NULL))`;
/** Completed slices of workflow `?1` with landed commits, those with a Control first, then the latest. */
const CANDIDATES = `SELECT s.id AS sliceId, ${CODE} AS code, s.title, s.landed_from AS landedFrom, s.landed_to AS landedTo, ${HAS_CONTROL} AS hasControl
  FROM slices AS s WHERE s.state IN ('completed', 'released') AND s.landed_from IS NOT NULL AND s.landed_to IS NOT NULL
    AND coalesce(s.workflow_slug, s.slice_kind) = ?1
  ORDER BY hasControl DESC, s.updated_at DESC, s.id LIMIT ?3`;
const LATEST_RUN = 'SELECT id FROM runs WHERE slice_id = ? ORDER BY created_at DESC LIMIT 1';
/** An arm's reading of a dispatch: its time active (else its wall time), cost and where the cost came from, and its session. */
const ARM = `SELECT d.id, d.rowid AS seq, d.outcome, d.verdict, d.summary, d.findings_json AS findings, d.last_error AS error, d.cost_usd AS costUsd,
    d.cost_source AS costSource, d.model_id AS modelId, d.input_tokens AS inputTokens, d.output_tokens AS outputTokens,
    d.cache_read_tokens AS cacheReadTokens, d.cache_write_tokens AS cacheWriteTokens, d.thought_tokens AS thoughtTokens, CASE WHEN d.active_ms > 0 THEN d.active_ms ELSE max(0, coalesce(d.ended_at, d.created_at) - d.created_at) END AS durationMs,
    (SELECT s.id FROM sessions AS s WHERE s.dispatch_id = d.id LIMIT 1) AS sessionId
  FROM step_dispatches AS d`;
const CONTROL_BUILD = `${ARM} WHERE d.run_id = ? AND d.step_name = ? AND d.outcome IN ('succeeded', 'failed') ORDER BY d.rowid LIMIT 1`;
const CONTROL_REVIEW = `${ARM} WHERE d.run_id = ? AND d.step_name = ? AND d.outcome IN ('succeeded', 'failed') AND d.verdict IS NOT NULL ORDER BY d.rowid DESC LIMIT 1`;
const CHALLENGER = `${ARM} WHERE d.id = ?`;
/** The first check the Control's run made after its build. */
const FIRST_CHECK = "SELECT outcome FROM step_dispatches WHERE run_id = ? AND step_type = 'command' AND rowid > ? AND outcome IN ('succeeded', 'failed') ORDER BY rowid LIMIT 1";
const REPAIRS = "SELECT count(*) AS n FROM step_dispatches WHERE run_id = ? AND step_type = 'repair' AND outcome IN ('succeeded', 'failed')";
const VERDICT = 'SELECT verdict, summary, findings_json AS findings FROM step_dispatches WHERE id = ?';
const OPEN_CHAT = 'SELECT 1 AS yes FROM sessions WHERE id = ? AND ended_at IS NULL';
const ADD_RUN = `INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'active', ?, ?, 'delivery', ?, ?)`;
const RUN = `SELECT id AS runId, lead_session_id AS sessionId, pipeline_json AS stored, ended_at AS endedAt FROM runs
  WHERE id = ? AND slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery'`;
/** Open A/B runs, oldest first, through `runs_open`. */
const OPEN_RUNS = "SELECT id FROM runs WHERE ended_at IS NULL AND slice_id IS NULL AND workflow_kind = 'delivery' ORDER BY created_at";
const SAVE_RUN = 'UPDATE runs SET pipeline_json = ?, updated_at = ? WHERE id = ?';
const END_RUN = 'UPDATE runs SET state = ?1, pipeline_json = ?2, updated_at = ?3, ended_at = ?3 WHERE id = ?4 AND ended_at IS NULL';
/** A replay's dispatch is kept out of the live workflow rankings (`EfficiencyStore.stepRankings`), its turns still counted as project spend. */
const UNRANKED = 'UPDATE step_dispatches SET workflow_kind = NULL WHERE id = ?';

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const fail = (what: string) => (error: unknown): void => console.error(`relay-engine: ${what}:`, error);
const clip = (text: string | null): string | null => (text === null || text.length <= CARD_TEXT_CHARS ? text : `${text.slice(0, CARD_TEXT_CHARS - 1)}…`);
const cardKey = (runId: string): string => `abtest:${runId}`;
const failed = (summary: string, route?: StepSlotConfig): StepResult => ({ outcome: 'failed', summary, ...(route ? { route } : {}) });
const notRun = (summary: string): Replayed => ({ result: failed(summary), ran: false, sessionId: null });
const routeName = ({ runner, model, effort }: StepSlotConfig): string => `${runner}/${model}${effort ? ` (${effort})` : ''}`;
const findingsOf = (row: Pick<ArmRow, 'findings'>): number => (row.findings === null ? 0 : (JSON.parse(row.findings) as unknown[]).length);
const average = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((sum, each) => sum + each, 0) / values.length);
const wholeAverage = (values: readonly number[]): number | null => {
  const mean = average(values);
  return mean === null ? null : Math.round(mean);
};

/** Where a total's costs came from: the one source they share, `mixed` when they differ, null when none says. */
function sourceOf(sources: readonly CostSource[]): CostSource {
  const known = new Set(sources.filter((each) => each !== null));
  if (known.size === 0) return null;
  return known.size === 1 ? [...known][0]! : 'mixed';
}

/** The scorecard's totals over its completed trials, each arm over the trials it has. */
function summarize(trials: readonly AbTestTrial[]): Summary {
  const completed = trials.filter((trial) => trial.status === 'completed');
  const arms = (side: 'control' | 'challenger'): AbTestArm[] => completed.flatMap((trial) => (trial[side] ? [trial[side]] : []));
  const [control, challenger] = [arms('control'), arms('challenger')];
  const total = (each: readonly AbTestArm[]): number => each.reduce((sum, arm) => sum + arm.costUsd, 0);
  const findings = (each: readonly AbTestArm[]): number | null => average(each.flatMap((arm) => (arm.findingsCount === undefined ? [] : [arm.findingsCount])));
  return {
    completedTrials: completed.length,
    controlPassed: control.filter((arm) => arm.passed).length,
    challengerPassed: challenger.filter((arm) => arm.passed).length,
    controlAvgMs: wholeAverage(control.map((arm) => arm.durationMs)),
    challengerAvgMs: wholeAverage(challenger.map((arm) => arm.durationMs)),
    controlTotalCostUsd: total(control),
    challengerTotalCostUsd: total(challenger),
    controlCostSource: sourceOf(control.map((arm) => arm.costSource)),
    challengerCostSource: sourceOf(challenger.map((arm) => arm.costSource)),
    controlAvgRepairs: average(control.flatMap((arm) => (arm.repairCount === undefined ? [] : [arm.repairCount]))),
    controlAvgFindings: findings(control),
    challengerAvgFindings: findings(challenger),
  };
}

export class AbTestRunner {
  private readonly conn: SqlConnection;
  private readonly store: RuntimeStore;
  private readonly now: () => number;
  private readonly driving = new Map<string, Driven>();
  /** Runs an `apply` is settling now: a second one waits for neither the host nor a stale card. */
  private readonly applying = new Set<string>();
  private closed = false;

  constructor(private readonly options: AbTestRunnerOptions) {
    this.conn = options.conn;
    this.store = new RuntimeStore(options.conn);
    this.now = options.now ?? Date.now;
  }

  /** The `pipeline.abTest` procedure, one op at a time. */
  async handle(input: RpcInput<'pipeline.abTest'>): Promise<RpcOutput<'pipeline.abTest'>> {
    switch (input.op) {
      case 'candidates': return { op: 'candidates', slices: this.candidates(input.workflowSlug, input.stepName) };
      case 'start': return { op: 'start', runId: this.start(input) };
      case 'status': return { op: 'status', card: this.loaded(input.runId).stored.card };
      case 'apply': return { op: 'apply', ...await this.apply(input.runId, input.target) };
    }
  }

  /** Whether `runId` is an A/B run. */
  owns(runId: string): boolean {
    return this.load(runId) !== undefined;
  }

  /**
   * Stops an open A/B run: its trial in flight ends interrupted and its worktree goes, its unfinished trials are stopped
   * (finished ones kept), and Lead hears of it when Lead started it and someone else stopped it.
   */
  async stop(runId: string, actor: StopActor): Promise<void> {
    if (this.load(runId)?.endedAt !== null) throw new Error(`Run ${runId} is no open A/B test`);
    const driven = this.driving.get(runId);
    if (driven) {
      driven.abort.abort(new Error(STOP_REASON[actor]));
      await driven.done;
    } else {
      await this.options.worktrees.removeForRun(runId).catch(fail(`removing A/B test ${runId}'s worktree`));
    }
    this.finish(runId, 'stopped', STOP_REASON[actor], actor !== 'lead');
  }

  /** Drives every open A/B run not driven now: after a restart, each resumes at its first trial not yet ended. Called once the host's snapshots are in. */
  resume(): void {
    for (const { id } of this.conn.prepare(OPEN_RUNS).all() as { id: string }[]) this.drive(id);
  }

  /** The watchdog reaped dispatch `dispatchId`: its replay's runner is ended, and that trial ends on what it had. */
  abort(dispatchId: string, reason: string): void {
    for (const driven of this.driving.values()) if (driven.step?.dispatchId === dispatchId) driven.step.abort.abort(new Error(reason));
  }

  /** Stops driving: each trial in flight ends interrupted, its worktree removed, and its run stays open to resume once the engine starts again. */
  async close(): Promise<void> {
    this.closed = true;
    const driven = [...this.driving.values()];
    for (const each of driven) each.abort.abort(new Error(DRAINED));
    await Promise.all(driven.map((each) => each.done));
  }

  private candidates(workflowSlug: string, stepName: StepName, limit = CANDIDATES_MAX): AbTestCandidate[] {
    const rows = this.conn.prepare(CANDIDATES).all(workflowSlug, stepName, limit) as unknown as (Omit<AbTestCandidate, 'hasControl'> & { hasControl: number })[];
    return rows.map((row) => ({ ...row, hasControl: row.hasControl === 1 }));
  }

  /** Starts a replay of `challenger` on the slices named (or the latest), its card in chat `sessionId`; answers its id at once and runs it in the background. */
  private start(input: Start): RunId {
    if (this.closed) throw new Error('The engine is draining: nothing new is started');
    const workflow = this.options.snapshots().workflows?.workflows.find((each) => each.slug === input.workflowSlug);
    if (!workflow) throw new Error(`This project has no workflow "${input.workflowSlug}"`);
    if (workflow.kind !== 'delivery') throw new Error(`Workflow "${workflow.slug}" is a ${workflow.kind} workflow: only a delivery workflow's steps are A/B tested`);
    const step = workflow.steps.find((each) => each.step_name === input.stepName && each.step_type === STEP_TYPE[input.stepName] && each.enabled);
    if (!step) throw new Error(`Workflow "${workflow.slug}" has no enabled ${input.stepName} step`);
    this.refuseChallenger(workflow, step, input.challenger);
    const slices = this.slicesFor(input);
    const runId = randomUUID();
    if (!isId('run', runId)) throw new Error(`randomUUID gave a non-canonical id ${runId}`);
    const card: AbTestCard = {
      runId, workflowSlug: workflow.slug, workflowTitle: workflow.title, stepName: input.stepName, challenger: input.challenger, initiatedBy: input.initiatedBy,
      state: 'running', trials: slices.map((slice) => this.trialOf(slice, input.stepName)), summary: summarize([]), decision: null, error: null,
    };
    const at = this.now();
    const objective = `A/B test ${workflow.slug}.${input.stepName} vs ${routeName(input.challenger)}`;
    this.conn.transaction(() => {
      if (!this.conn.prepare(OPEN_CHAT).get(input.sessionId)) throw new Error(`No open chat ${input.sessionId}`);
      this.conn.prepare(ADD_RUN).run(runId, input.sessionId, objective, JSON.stringify({ workflow, card } satisfies Stored), workflow.id, workflow.slug, at, at);
      this.conn.changed('runs', runId);
      this.saveCard(input.sessionId, card, at);
    });
    this.drive(runId);
    return runId;
  }

  /** Refuses a challenger that cannot run now: no such subscription, no model of it available, or an effort its subscription does not offer. */
  private refuseChallenger(workflow: Workflow, step: WorkflowStep, challenger: StepSlotConfig): void {
    const snap = this.options.snapshots();
    const availability = availabilityOf(snap, this.now());
    if (!availability) throw new Error('The host has not said yet which models it can run');
    const launch = runnerLaunch(challenger.runner, availability.subscriptions, secretEnvFor(snap.secrets, challenger.runner));
    if (typeof launch === 'string') throw new Error(launch);
    const effort = effortProblem(challenger, availability.subscriptions);
    if (effort !== null) throw new Error(`The challenger cannot run: ${effort}`);
    // Only the challenger is routed, as the owner picked it: a review is never moved off its family.
    const routed = routeStep({ workflowSlug: workflow.slug, step: { ...step, models: [challenger] }, tried: [] }, availability);
    if (routed.kind === 'hold') throw new Error(`The challenger ${routeName(challenger)} cannot run now (${routed.hold.code}: ${routed.hold.reason})`);
  }

  /** The slices a start replays: those it names (each completed with landed commits), else the latest of its workflow. */
  private slicesFor({ workflowSlug, stepName, sliceIds, count }: Start): SliceSource[] {
    if (sliceIds === undefined) {
      const picked = this.candidates(workflowSlug, stepName, count ?? ABTEST_MAX_SLICES);
      if (picked.length === 0) throw new Error(`No completed slices with recorded commits on workflow "${workflowSlug}" yet`);
      return picked.map(({ sliceId }) => this.slice(sliceId)!);
    }
    const ids = [...new Set(sliceIds)];
    if (ids.length === 0 || ids.length > ABTEST_MAX_SLICES) throw new Error(`Name 1 to ${ABTEST_MAX_SLICES} slices to replay`);
    return ids.map((sliceId) => {
      const slice = this.slice(sliceId);
      if (!slice) throw new Error(`No slice ${sliceId}`);
      if (slice.state !== 'completed' && slice.state !== 'released') throw new Error(`Slice "${slice.title}" is ${slice.state}: only a completed slice is replayed`);
      if (!slice.landedFrom || !slice.landedTo) throw new Error(`Slice "${slice.title}" has no recorded landed commits to replay from`);
      return slice;
    });
  }

  private slice(sliceId: string): SliceSource | undefined {
    return this.conn.prepare(SLICE).get(sliceId) as SliceSource | undefined;
  }

  /** A pending trial of `slice`, its Control read from its latest run (null when that run recorded none for the step). */
  private trialOf(slice: SliceSource, stepName: StepName): AbTestTrial {
    const run = (this.conn.prepare(LATEST_RUN).get(slice.sliceId) as { id: string } | undefined)?.id;
    return {
      sliceId: slice.sliceId, code: slice.code, title: slice.title, landedFrom: slice.landedFrom!, landedTo: slice.landedTo!, status: 'pending',
      control: run === undefined ? null : this.controlOf(run, stepName), challenger: null, startedAt: null, endedAt: null,
    };
  }

  /** The Control: a build's first finished dispatch with whether it and its first check passed and the repairs its run needed; a review's latest verdict. */
  private controlOf(runId: string, stepName: StepName): AbTestArm | null {
    if (stepName === 'review') {
      const row = this.conn.prepare(CONTROL_REVIEW).get(runId, stepName) as ArmRow | undefined;
      return row ? this.reviewArm(repriced(row)) : null;
    }
    const stored = this.conn.prepare(CONTROL_BUILD).get(runId, stepName) as ArmRow | undefined;
    if (!stored) return null;
    const row = repriced(stored);
    const check = this.conn.prepare(FIRST_CHECK).get(runId, row.seq) as { outcome: string } | undefined;
    const repairCount = (this.conn.prepare(REPAIRS).get(runId) as { n: number }).n;
    return { ...this.arm(row, row.outcome === 'succeeded' && (check === undefined || check.outcome === 'succeeded')), repairCount, summary: clip(row.summary) };
  }

  private arm(row: ArmRow, passed: boolean): AbTestArm {
    return { route: this.store.stampedRoute(row.id), passed, durationMs: row.durationMs, costUsd: row.costUsd, costSource: row.costSource, sessionId: row.sessionId };
  }

  private reviewArm(row: ArmRow): AbTestArm {
    return { ...this.arm(row, row.verdict !== null), verdict: row.verdict, findingsCount: findingsOf(row), summary: clip(row.summary) };
  }

  /** Settles an ended run: the challenger first in the step of this project's workflow or the host's, or the Control kept; the card says which. */
  private async apply(runId: string, target: Target): Promise<{ applied: Target; workflowSlug: string; stepName: StepName }> {
    const { card } = this.loaded(runId).stored;
    if (card.state === 'running') throw new Error('Wait for the A/B test to finish or stop it before applying');
    if (card.decision !== null) throw new Error(`This A/B test was already settled as ${card.decision.target}`);
    if (this.applying.has(runId)) throw new Error('This A/B test is being settled now');
    this.applying.add(runId);
    try {
      if (target !== 'keep') await this.promote(card, target === 'project' ? { projectId: this.options.projectId } : {});
      this.update(runId, (now) => ({ ...now, decision: { target, at: this.now() } }));
    } finally {
      this.applying.delete(runId);
    }
    return { applied: target, workflowSlug: card.workflowSlug, stepName: card.stepName };
  }

  /** Puts the card's challenger first in its step's models, in the workflow as `scope` (a project's, or the host's) has it now. */
  private async promote(card: AbTestCard, scope: { projectId?: string }): Promise<void> {
    const { bridge } = this.options;
    const listed = await bridge.host('global.workflows.list', scope);
    const workflow = listed.workflows.find((each) => each.workflow.slug === card.workflowSlug)?.workflow;
    if (!workflow) throw new Error(`Workflow "${card.workflowSlug}" is gone`);
    const steps = workflow.steps.map((step) => (step.step_name === card.stepName ? { ...step, models: withoutRepeatedSlots([card.challenger, ...step.models]) } : step));
    if (!steps.some((step) => step.step_name === card.stepName)) throw new Error(`Workflow "${card.workflowSlug}" has no ${card.stepName} step any more`);
    const { slug, title, kind, usesWorktree, onFailure } = workflow;
    await bridge.host('global.workflows.change', { op: 'save', ...scope, workflow: { slug, title, kind, usesWorktree, onFailure, steps } });
  }

  private drive(runId: string): void {
    if (this.closed || this.driving.has(runId)) return;
    const driven: Driven = { abort: new AbortController(), step: null, done: Promise.resolve() };
    this.driving.set(runId, driven);
    driven.done = this.advance(runId, driven).catch(fail(`driving A/B test ${runId}`)).finally(() => this.driving.delete(runId));
  }

  /** Runs the run's trials not yet ended, in order, one worktree at a time, until it ends or is stopped or drained. */
  private async advance(runId: string, driven: Driven): Promise<void> {
    const run = this.load(runId);
    if (!run || run.endedAt !== null) return;
    const { worktrees } = this.options;
    // A crashed engine's trial left its worktree behind: it goes before the trial runs again.
    await worktrees.removeForRun(runId).catch(fail(`removing A/B test ${runId}'s stale worktree`));
    try {
      for (const [index, trial] of run.stored.card.trials.entries()) {
        if (!OPEN.has(trial.status)) continue;
        if (driven.abort.signal.aborted) return;
        const started = this.update(runId, (card) => withTrial(card, index, { status: 'running', startedAt: this.now(), endedAt: null, challenger: null }));
        const ended = await this.trial(run, started.trials[index]!, driven, (sessionId) => this.update(runId, (card) => withTrial(card, index, { challenger: pendingArm(card, sessionId) })));
        if (ended === 'interrupted') return;
        this.update(runId, (card) => withTrial(card, index, ended));
      }
      const { trials } = this.loaded(runId).stored.card;
      const completed = trials.some((trial) => trial.status === 'completed');
      this.finish(runId, completed ? 'completed' : 'failed', completed ? null : 'No trial could be replayed');
    } finally {
      await worktrees.removeForRun(runId).catch(fail(`removing A/B test ${runId}'s worktree`));
    }
  }

  /** Replays the challenger on one trial's slice as one dispatch; interrupted when the run is stopped or drained. */
  private async trial(run: Run, trial: AbTestTrial, driven: Driven, onSession: (sessionId: SessionId) => void): Promise<'interrupted' | Partial<AbTestTrial>> {
    const { workflow, card } = run.stored;
    const step = workflow.steps.find((each) => each.step_name === card.stepName)!;
    const replayed = { ...step, step_name: `${trial.sliceId}:${step.step_name}`, models: [card.challenger] };
    const { id: dispatchId } = this.conn.transaction(() => {
      const opened = this.store.openDispatch(run.runId, replayed, this.now());
      this.conn.prepare(UNRANKED).run(opened.id);
      return opened;
    });
    const own = new AbortController();
    driven.step = { dispatchId, abort: own };
    const signal = AbortSignal.any([driven.abort.signal, own.signal]);
    let ended: Replayed;
    try {
      ended = await this.replay(run, step, trial, dispatchId, signal, onSession);
    } catch (error) {
      ended = { result: failed(reasonOf(error), card.challenger), ran: true, sessionId: null };
    } finally {
      driven.step = null;
    }
    if (driven.abort.signal.aborted) {
      this.store.endDispatches([dispatchId], 'interrupted', reasonOf(driven.abort.signal.reason), this.now());
      return 'interrupted';
    }
    // A dispatch the watchdog already ended keeps how it recorded it.
    this.conn.transaction(() => this.store.finishDispatch(dispatchId, toEnd(ended.result), this.now()));
    const challenger = this.challengerArm(card, dispatchId, ended.result);
    return { status: ended.ran ? 'completed' : 'failed', challenger: { ...challenger, sessionId: challenger.sessionId ?? ended.sessionId as SessionId | null }, endedAt: this.now() };
  }

  /** The challenger's arm as the recorded dispatch has it: a dispatch the watchdog timed out stays failed whatever the step said. */
  private challengerArm(card: AbTestCard, dispatchId: DispatchId, result: StepResult): AbTestArm {
    const row = this.conn.prepare(CHALLENGER).get(dispatchId) as unknown as ArmRow;
    const timedOut = row.outcome === 'timed_out';
    const error = timedOut
      ? clip(row.error ?? 'Timed out')
      : (result.outcome === 'failed' ? clip(result.summary ?? 'Failed') : null);
    return card.stepName === 'build'
      ? { ...this.arm(row, !timedOut && result.outcome === 'succeeded'), repairCount: 0, summary: clip(result.summary ?? null), error }
      : { ...this.reviewArm(row), ...(timedOut ? { passed: false } : {}), error };
  }

  /**
   * The replay itself, in a throwaway detached worktree removed before this settles: a build from the commit the slice
   * started at, built once and checked (nothing recorded on the slice); a review of what it landed, at the commit it landed.
   */
  private async replay(run: Run, step: WorkflowStep, trial: AbTestTrial, dispatchId: DispatchId, signal: AbortSignal, onSession: (sessionId: SessionId) => void): Promise<Replayed> {
    const { card } = run.stored;
    const slice = this.slice(trial.sliceId);
    if (!slice) return notRun(`Slice ${trial.sliceId} is gone`);
    const snap = this.options.snapshots();
    const availability = availabilityOf(snap, this.now());
    if (!availability) return notRun('The host has not said yet which models it can run');
    const launch = runnerLaunch(card.challenger.runner, availability.subscriptions, secretEnvFor(snap.secrets, card.challenger.runner));
    if (typeof launch === 'string') return notRun(launch);
    this.store.stampRoute(dispatchId, card.challenger);
    const builds = card.stepName === 'build';
    let worktree: Worktree;
    try {
      worktree = await this.options.worktrees.createReplay(run.runId, builds ? trial.landedFrom : trial.landedTo, { install: builds });
    } catch (error) {
      return notRun(reasonOf(error));
    }
    try {
      return await this.replayIn({ run, step, trial, slice, launch, worktree, dispatchId, signal, onSession });
    } finally {
      await this.options.worktrees.remove(worktree).catch(fail(`removing A/B test ${run.runId}'s worktree`));
    }
  }

  /** The challenger's one turn in the replay's worktree, then a build's check or a review's verdict. */
  private async replayIn(replay: Replay): Promise<Replayed> {
    const { run, step, trial, slice, worktree, dispatchId, signal } = replay;
    const { challenger, stepName } = run.stored.card;
    const builds = stepName === 'build';
    const reviewed = builds ? undefined : { baseCommit: trial.landedFrom, changedFiles: await changedPaths(worktree.path, trial.landedFrom, 'HEAD').catch(() => undefined) };
    const context = {
      sliceId: trial.sliceId, runId: run.runId, dispatchId, step, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
      decisions: builds ? [] : this.store.decisions(slice.milestoneId), signal,
      heartbeat: () => this.store.heartbeat(dispatchId, this.now()), routed: () => undefined,
    };
    const ask = stepTask({ conn: this.conn, blobs: this.options.blobs }, context, builds, [], reviewed);
    const task = await buildSliceTask(this.conn, this.options.recordsDir, { id: trial.sliceId, title: slice.title, plan: slice.plan }, builds ? 'build' : 'review', ask);
    const opened: { sessionId: string | null } = { sessionId: null };
    let turn: StepResult;
    try {
      turn = await withLease(this.options.leases, 'agent', run.runId, ({ budget }) =>
        this.turn(slice, step, dispatchId, challenger, replay.launch, worktree.path, task, signal, builds ? budget : undefined, (id) => {
          opened.sessionId = id;
          replay.onSession(id as SessionId);
        }), signal);
    } catch (error) {
      // No lease, or a runner that never started, is a trial that could not run; one that failed mid-turn ran.
      return { result: failed(reasonOf(error), challenger), ran: opened.sessionId !== null, sessionId: opened.sessionId };
    }
    const { sessionId } = opened;
    if (signal.aborted) return { result: { ...failed(reasonOf(signal.reason), turn.route ?? challenger), ...(turn.usage ? { usage: turn.usage } : {}) }, ran: true, sessionId };
    if (turn.outcome === 'failed') return { result: turn, ran: true, sessionId };
    const outcome = await (builds ? this.checked(run.stored.workflow, worktree, step, dispatchId, signal) : this.judged(dispatchId));
    return { result: { ...outcome, ...(turn.route ? { route: turn.route } : {}), ...(turn.usage ? { usage: turn.usage } : {}) }, ran: true, sessionId };
  }

  /**
   * A replayed build's outcome: refused when it changed nothing, else the project check on it, recorded nowhere on the slice.
   * The check is held to the workflow's enabled `command` step's limits, as the Control's was; the build's own idle limit is
   * far shorter than a test run's. A workflow with no such step falls back to `step`.
   */
  private async checked(workflow: Workflow, worktree: Worktree, step: WorkflowStep, dispatchId: string, signal: AbortSignal): Promise<StepResult> {
    const changed = await this.options.worktrees.changedFiles(worktree);
    if (changed.length === 0) return { ...failed('The build made no changes: an empty build is not a build'), failureKind: 'empty_build' };
    const { conn, blobs, worktrees, leases } = this.options;
    const ran = await runCheck({ conn, blobs, worktrees, now: this.now, ...(leases ? { leases } : {}) }, worktree.path, signal, () => this.store.heartbeat(dispatchId, this.now()), undefined, { changedFiles: changed, step: workflow.steps.find((s) => s.enabled && s.step_type === 'command') ?? step });
    return ran.passed ? { outcome: 'succeeded', summary: `${changed.length} files changed; ${ran.summary}` } : { ...failed(ran.summary), ...(ran.failureKind ? { failureKind: ran.failureKind } : {}) };
  }

  /** A replayed review's outcome: the verdict its reviewer recorded, with its summary and findings. */
  private judged(dispatchId: string): StepResult {
    const row = this.conn.prepare(VERDICT).get(dispatchId) as { verdict: StepResult['verdict'] | null; summary: string | null; findings: string | null };
    if (!row.verdict) return { ...failed('The reviewer gave no verdict'), failureKind: 'no_verdict' };
    return { outcome: 'succeeded', verdict: row.verdict, summary: row.summary ?? `Reviewer: ${row.verdict}`, ...(row.findings === null ? {} : { findings: JSON.parse(row.findings) as string[] }) };
  }

  /** One turn of a fresh ACP session in the replay's worktree, ended (and its runner gone) before this settles; a build is contained by `budget`. */
  private async turn(
    slice: SliceSource, step: WorkflowStep, dispatchId: DispatchId, route: StepSlotConfig, launch: RunnerLaunch, cwd: string, task: string,
    signal: AbortSignal, budget: ResourceBudget | undefined, onSession: (sessionId: string) => void,
  ): Promise<StepResult> {
    const { conn, blobs } = this.options;
    const agent = stepIdentity(step);
    const sessionId = randomUUID();
    const acp = await AcpSession.start({
      conn, blobs, spawn: this.options.spawn, tools: this.options.tools, toolBridge: launch.toolBridge, route, now: this.now, cwd, env: launch.launch.env,
      dialect: dialectFor(launch.providerKey), agentName: agent.name, command: [launch.launch.command, ...launch.launch.args],
      caller: { role: 'worker', sessionId, dispatchId }, ...(budget ? { budget } : {}),
      ...(this.options.onAuthFailed ? { onAuthFailed: this.options.onAuthFailed } : {}),
      ...(this.options.onTurnUsage ? { onTurnUsage: this.options.onTurnUsage } : {}),
    }, signal);
    onSession(sessionId);
    const kill = (): void => acp.kill();
    signal.addEventListener('abort', kill, { once: true });
    try {
      const prompt = await promptOf(this.options, { sessionId, instructions: agent.instructions, task });
      const end = await acp.prompt(prompt, 'step');
      const usage = turnUsage(conn, dispatchId, route.model, end.usage);
      if (end.state === 'failed') return { ...failed(end.stopReason ?? 'The runner failed', route), usage };
      const said = lastWords(new ChatReads(conn, (hash) => blobs.read(hash)), sessionId);
      return { outcome: 'succeeded', route, usage, summary: said };
    } finally {
      signal.removeEventListener('abort', kill);
      acp.kill();
      await acp.exited;
    }
  }

  /** Ends the run as `state`: its unfinished trials stopped, its card settled, and Lead mailed how it ended when Lead started it and `notify`. */
  private finish(runId: string, state: RunState, error: string | null, notify = true): void {
    const at = this.now();
    const mailedTo = this.conn.transaction((): string | null => {
      const run = this.load(runId);
      if (!run || run.endedAt !== null) return null;
      const trials = run.stored.card.trials.map((trial) => (OPEN.has(trial.status) ? { ...trial, status: 'stopped' as const, endedAt: trial.startedAt === null ? null : at } : trial));
      const card: AbTestCard = { ...run.stored.card, state, error: clip(error), trials, summary: summarize(trials) };
      this.conn.prepare(END_RUN).run(state, JSON.stringify({ ...run.stored, card } satisfies Stored), at, runId);
      this.conn.changed('runs', runId);
      this.saveCard(run.sessionId, card, at);
      if (!notify || card.initiatedBy !== 'lead' || run.sessionId === null) return null;
      keepMail(this.conn, { runId, from: null, to: run.sessionId, kind: 'report', body: outcomeNote(card), at }, this.options.blobs);
      return run.sessionId;
    });
    if (mailedTo !== null) this.options.onMail(mailedTo);
  }

  /** Rewrites the open run's card with `change` (its summary recomputed) in `runs` and in its chat, in one transaction; answers the new card. */
  private update(runId: string, change: (card: AbTestCard) => AbTestCard): AbTestCard {
    return this.conn.transaction(() => {
      const run = this.loaded(runId);
      const changed = change(run.stored.card);
      const card = { ...changed, summary: summarize(changed.trials) };
      const at = this.now();
      this.conn.prepare(SAVE_RUN).run(JSON.stringify({ ...run.stored, card } satisfies Stored), at, runId);
      this.conn.changed('runs', runId);
      this.saveCard(run.sessionId, card, at);
      return card;
    });
  }

  private load(runId: string): Run | undefined {
    const row = this.conn.prepare(RUN).get(runId) as (Omit<Run, 'stored'> & { stored: string }) | undefined;
    if (!row) return undefined;
    const stored = JSON.parse(row.stored) as Partial<Stored>;
    // Another delivery run outside a slice (none is made today) has no card: it is not an A/B run.
    return stored.card && stored.workflow ? { ...row, stored: stored as Stored } : undefined;
  }

  private loaded(runId: string): Run {
    const run = this.load(runId);
    if (!run) throw new Error(`Run ${runId} is no A/B test`);
    return run;
  }

  /** Writes the run's card whole into chat `sessionId`, inside the caller's transaction; nowhere once that chat is gone. */
  private saveCard(sessionId: string | null, card: AbTestCard, at: number): void {
    if (sessionId !== null) saveNoticeCard(this.conn, sessionId, cardKey(card.runId), { noticeKind: 'abtest_run', state: card.state, text: JSON.stringify(card) }, at);
  }
}

/** `card` with trial `index` changed by `change`. */
const withTrial = (card: AbTestCard, index: number, change: Partial<AbTestTrial>): AbTestCard =>
  ({ ...card, trials: card.trials.map((trial, at) => (at === index ? { ...trial, ...change } : trial)) });

/** The challenger arm while its replay runs: only its route and the session whose transcript the card opens. */
const pendingArm = (card: AbTestCard, sessionId: SessionId): AbTestArm =>
  ({ route: card.challenger, passed: false, durationMs: 0, costUsd: 0, costSource: null, sessionId });

/** What Lead is mailed when its A/B run ends: the head-to-head in one line per arm. */
function outcomeNote(card: AbTestCard): string {
  const { summary: s } = card;
  const cost = (usd: number, source: CostSource): string => `$${usd.toFixed(2)}${source ? ` ${source}` : ''}`;
  const ms = (value: number | null): string => (value === null ? 'n/a' : `${Math.round(value / 1000)}s`);
  const head = `A/B test of ${card.workflowSlug}.${card.stepName} vs ${routeName(card.challenger)} (run ${card.runId}) ${card.state}${card.error ? `: ${card.error}` : '.'}`;
  if (s.completedTrials === 0) return head;
  return [
    head, `Over ${s.completedTrials} slice(s):`,
    `- Control: ${s.controlPassed} passed, avg ${ms(s.controlAvgMs)}, ${cost(s.controlTotalCostUsd, s.controlCostSource)}`,
    `- Challenger: ${s.challengerPassed} passed, avg ${ms(s.challengerAvgMs)}, ${cost(s.challengerTotalCostUsd, s.challengerCostSource)}`,
    'Settle it with workflow abtest_apply (project, global or keep).',
  ].join('\n');
}
