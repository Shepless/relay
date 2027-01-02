// Playbooks: a thinking workflow run once on an objective, outside any slice (`runs.slice_id` NULL, `workflow_kind = 'thinking'`).
// Its enabled steps (`agent`, `review`, `command`, `gate`) run in order, each model step as one ACP turn handed what the steps before it
// left (at most HANDOFF_MAX_BYTES), each attempt a `step_dispatches` row carrying its deadlines so the watchdog reaps it. Its
// progress is one notice card (`playbook:<runId>`) in the chat that owns the run (`runs.lead_session_id`: the one it was started
// from, until a handover moves it), written whole in one statement on each change. The owner is read at every write and never held
// across an await, so ongoing work follows a handover. Everything a restart needs is in `project.db`: a restarted engine resumes each open run at its first step not yet
// succeeded. A step works where the owning chat does (`session-context.ts`): its workspace, else the repository. Its copy is removed
// whenever it stops being driven, and every success or failure goes through the outbox to the owning chat, else Primary Lead.
// A triggered run has its card in the project's Lead chat when one is open. A `gate` step
// parks the run (`runs.state = 'awaiting_gate'`) with no dispatch open and no lease held, so the watchdog never reaps an
// overnight wait and the engine may hibernate; the owner's answer (`resolveGate`) or a stop is what moves it on. The owner may
// also send the step before the gate back (`revise`): that step's succeeded dispatch becomes `outcome = 'revised'`, the gate
// keeps their note as a `revised` dispatch of its own, and the redo is handed both, so a restart in the redo resumes the same way.
import { enabledSteps, encodeSurfaceDetails, isId, parseSurfaceDetails, ownerLabel, renderSurface, routeLabel, withoutRepeatedSlots, withDetails, type PlaybookFailureCause, type DispatchHandoffKind, isModelStepType, playbookCardKey, stepOutputOf, type DispatchId, type RpcInput, type RunId, type StepOutputKind, type TriggerId, type StepSlotConfig, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { DomainEventsStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { isAcpAuthError } from '../execution/agent-launch';
import { stripAnsi } from './log-excerpt';
import { liveLeadChatSql } from '../acp/usage-sync';
import { randomUUID } from 'node:crypto';
import { AcpSession, whileSession, type AcpSessionOptions, type RelayMcp } from '../acp/session';
import { externalFor, type ExternalMcp } from '../acp/external-mcp';
import { runnerLaunch, secretEnvFor, type RunnerLaunch } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import type { Worktrees } from '../git/worktrees';
import type { PromptAssembler } from '../files/prompt';
import { overrideProblem, preflight, routeStep, sameRoute } from '../routing/router';
import { effortProblem } from '../tools/host-tools';
import { keepRecord } from '../tools/records';
import { ChatReads } from '../views/chat-reads';
import { withLease, type LeaseClient, type Snapshots } from '../views/session';
import type { ResourceBudget } from './containment';
import { availabilityOf, briefOf, lastWords, OUTPUT_DONE, promptOf, runCheck, turnUsage } from './adapters';
import { captureMail, conversationListener, leadTarget } from './mail';
import { saveNoticeCard } from './notice-card';
import { doneSteps, laneLabel, parkedGate, type Handed, type ParkedGate } from './parked-gate';
import { lanesOf, roundOf, type LaneDetail } from './playbook-steps';
import { toEnd, type StepResult } from './runner';
import { recordDispatchHandoff, RuntimeStore } from './runtime';
import { resolveSessionExecutionContext } from './session-context';
import { stepIdentity } from './step-prompts';

type StopActor = 'owner' | 'lead' | 'relay';
type Starter = RpcInput<'pipeline.runWorkflow'>['initiatedBy'] | 'trigger';
type RunState = 'completed' | 'failed' | 'stopped';

interface PlaybookRunnerOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  /** A workflow that `usesWorktree` works in one copy per run, removed when the run stops being driven. */
  readonly worktrees: Pick<Worktrees, 'project' | 'createBuild' | 'buildFor' | 'removeForRun' | 'changedFiles' | 'toolsEnv' | 'setUpIfPending' | 'finishAdoptions' | 'invalidateSetup'>;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: RelayMcp;
  /** External MCP servers a playbook step's session starts with. */
  readonly externalMcp?: ExternalMcp;
  /** The host's latest pushes: the project's workflows, the subscriptions and the agents. */
  readonly snapshots: () => Snapshots;
  /** Where a step's reports are kept, as `artifact` keeps them. */
  readonly recordsDir: string;
  /** Told once when a runner rejects authentication, so the host can mark its subscription `auth_required`. */
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  readonly assemble?: PromptAssembler;
  readonly leases?: LeaseClient;
  readonly now?: () => number;
}

/** The workflow snapshot a run works from (`runs.pipeline_json`), with who started it. */
type Playbook = Workflow & { readonly initiatedBy: Starter };

interface Run {
  readonly runId: string;
  readonly objective: string;
  readonly playbook: Playbook;
  readonly state: string;
  readonly endedAt: number | null;
}

/** A record a step kept, as its `turn_artifact` notice names it. */
export interface Artifact { readonly type: 'report' | 'design' | 'screenshot'; readonly title: string; readonly path: string }

type StepStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'stopped';

/** The `playbook_run` notice's text (JSON): the run as the chat draws its card. */
export interface PlaybookCard {
  readonly runId: string;
  readonly workflowSlug: string;
  readonly title: string;
  readonly objective: string;
  readonly initiatedBy: Starter;
  readonly triggerId?: TriggerId;
  readonly cause?: PlaybookFailureCause;
  readonly state: 'running' | 'awaiting_gate' | RunState;
  readonly steps: readonly CardStep[];
  readonly error: string | null;
}

interface CardStep {
  readonly name: string;
  readonly type: string;
  readonly output: StepOutputKind;
  readonly status: StepStatus;
  readonly artifacts: readonly Artifact[];
  /** The step session of its latest model attempt, whose transcript the card opens; null before one starts (and for a `command` step). */
  readonly sessionId: string | null;
  readonly runner?: string | null;
  readonly model?: string | null;
  readonly effort?: StepSlotConfig['effort'] | null;
  /** When it last started, and when it ended; null before it starts, and while it runs. */
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  /** What the owner said as they approved the gate, as the steps after it are handed it; set only on a gate step they approved with a note. */
  readonly gateNote?: string;
  /** Every model lane of a step run side by side, in lane order (same shape the chat card reads); absent for a single-model step. */
  readonly lanes?: readonly LaneDetail[] | undefined;
}

type OnStepSession = (sessionId: string, route: StepSlotConfig) => void;

/** One run driven now: aborted (with why) to stop or drain it, and its dispatch in flight with that step's own abort, for the watchdog. */
interface Driven {
  readonly abort: AbortController;
  /** Each dispatch in flight (a side-by-side round has up to three) with its own abort, by id. */
  readonly steps: Map<string, AbortController>;
  done: Promise<void>;
}

/** How one dispatch ended, the records it kept, and whether another attempt could do better (`final`: no model can run it now). */
interface Ran { readonly cause?: PlaybookFailureCause; readonly result: StepResult; readonly artifacts: readonly Artifact[]; readonly final?: true }

/** At most this much of what the steps before left is handed to a step (and mailed to Lead at the end). */
const HANDOFF_MAX_BYTES = 24 * 1024;
/** How a gate's summary opens when the owner approves it: the steps after it are handed it whole, with any note. */
const GATE_APPROVED = 'Approved by the owner.';
/** How a gate's `revised` summary opens: the owner's note follows, as the redone step is handed it. */
const GATE_REVISED = 'The owner sent the step before this gate back with this feedback:';
/** At most this much of one step's output is kept on its dispatch. */
const OUTPUT_MAX_BYTES = 4000;
/** At most this much of why a side-by-side model did not answer is handed on. */
const FAILED_LANE_BYTES = 200;
export const OBJECTIVE_MAX_CHARS = 8000;
export const GATE_NOTE_MAX_CHARS = 4000;
/** The card shows at most this much of the objective and of why the run failed. */
const CARD_TEXT_BYTES = 400;
const RUNNABLE = new Set<WorkflowStep['step_type']>(['agent', 'review', 'command', 'gate']);
const STOP_REASON: Record<StopActor, string> = { owner: 'Stopped by the owner', lead: 'Stopped by Lead', relay: 'Stopped by Relay' };
const DRAINED = 'The engine stopped while this step ran';
const WORKSPACE_GONE = 'The workspace this workflow was started in was discarded or removed, so its next step did not run';
const CODE_DONE = 'Leave your work in this folder, then end your reply saying what you did.';

const OPEN_CHAT = 'SELECT 1 AS yes FROM sessions WHERE id = ? AND ended_at IS NULL';
export const LEAD_CHAT = liveLeadChatSql;
const ADD_RUN = `INSERT INTO runs (id, lead_session_id, trigger_id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 'thinking', ?, ?)`;
const RUN = `SELECT id AS runId, objective, pipeline_json AS playbook, state, ended_at AS endedAt FROM runs
  WHERE id = ? AND slice_id IS NULL AND workflow_kind = 'thinking'`;
const RUN_CHAT = 'SELECT lead_session_id AS sessionId FROM runs WHERE id = ?';
/** Open playbook runs to drive, oldest first, through `runs_open`: one parked at its gate waits for the owner, not for a driver. */
const OPEN_RUNS = `SELECT id FROM runs WHERE ended_at IS NULL AND state <> 'awaiting_gate' AND slice_id IS NULL AND workflow_kind = 'thinking'
  ORDER BY created_at`;
const PARK_RUN = "UPDATE runs SET state = 'awaiting_gate', updated_at = ? WHERE id = ? AND ended_at IS NULL AND state <> 'awaiting_gate'";
const UNPARK_RUN = "UPDATE runs SET state = 'active', updated_at = ? WHERE id = ? AND ended_at IS NULL AND state = 'awaiting_gate'";
/** The typed cause is kept on the run itself: a run may have no chat card to read it from. */
const END_RUN = `UPDATE runs SET state = ?1, updated_at = ?2, ended_at = ?2,
    pipeline_json = CASE WHEN ?4 IS NULL THEN pipeline_json ELSE json_set(pipeline_json, '$.cause', ?4) END
  WHERE id = ?3 AND ended_at IS NULL RETURNING id`;
/** What owner revisions left, in order: a step's output they sent back, and the gate dispatch holding their note. */
const REVISED_STEPS = `SELECT step_name AS step, summary, runner_kind AS runner, model_id AS model,
    json_extract(config_json, '$.round') AS round, json_extract(config_json, '$.lane') AS lane
  FROM step_dispatches WHERE run_id = ? AND outcome = 'revised' ORDER BY rowid`;
/** Sends back every step from the redone one through the gate (`?3`, a JSON array of names), so an approved gate between them runs again too. */
const REVISE_STEPS = `UPDATE step_dispatches SET outcome = 'revised', updated_at = ?1
  WHERE run_id = ?2 AND step_name IN (SELECT value FROM json_each(?3)) AND outcome = 'succeeded' RETURNING id`;
/** A run's attempts, oldest first, with each one's step session, for the lanes a card lists. */
const LANE_ATTEMPTS = `SELECT sd.step_name AS stepName, sd.outcome, sd.ended_at AS endedAt, sd.runner_kind AS runner, sd.model_id AS model,
  json_extract(sd.config_json, '$.round') AS round, json_extract(sd.config_json, '$.lane') AS lane,
  (SELECT s.id FROM sessions s WHERE s.dispatch_id = sd.id ORDER BY s.created_at DESC LIMIT 1) AS sessionId
  FROM step_dispatches sd WHERE sd.run_id = ? ORDER BY sd.created_at, sd.attempt`;
const CARD = 'SELECT payload_json AS payload FROM items WHERE session_id = ? AND item_key = ?';

/** `objective` with what a trigger's event adds, kept whole: the limit is on what someone wrote. */
const withContext = (objective: string, trigger: { readonly context?: string | undefined } | undefined): string =>
  (trigger?.context ? `${objective}\n\n${trigger.context}` : objective);

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const fail = (what: string) => (error: unknown): void => console.error(`relay-engine: ${what}:`, error);
const bytes = (text: string): number => Buffer.byteLength(text);

function clip(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  return `${Buffer.from(text).subarray(0, Math.max(0, max - 3)).toString('utf8').replace(/�$/, '')}…`;
}
function clipCardError(error: string): string {
  const parsed = parseSurfaceDetails(error);
  return encodeSurfaceDetails(clip(parsed.sentence, CARD_TEXT_BYTES), parsed.details ?? undefined, parsed.highlights);
}
/** How many models a step's first attempt runs side by side: its `parallelModels`, at most one per distinct model it lists. */
const laneCount = (step: WorkflowStep): number =>
  isModelStepType(step.step_type) ? Math.max(1, Math.min(step.parallelModels ?? 1, withoutRepeatedSlots(step.models).length)) : 1;
const laneSuffix = (lane: number | undefined): string => (lane === undefined ? '' : ` model ${lane + 1}`);
const failed = (summary: string, route?: StepSlotConfig): Ran => ({ result: { outcome: 'failed', summary, ...(route ? { route } : {}) }, artifacts: [] });

/** Why `workflow` cannot run as a playbook now; null when it can. */
function playbookProblem(workflow: Workflow, snapshots: Snapshots, now: number): string | null {
  const { slug } = workflow;
  if (workflow.kind !== 'thinking') return `Workflow "${slug}" is a ${workflow.kind} workflow: only a thinking workflow runs as a playbook`;
  const steps = enabledSteps(workflow);
  if (steps.length === 0) return `Workflow "${slug}" has no enabled step to run`;
  const other = steps.find((step) => !RUNNABLE.has(step.step_type));
  if (other) return `Workflow "${slug}" has a ${other.step_type} step (${other.step_name}): a playbook runs only agent, review, command and gate steps`;
  const availability = availabilityOf(snapshots, now);
  if (!availability) return 'The host has not said yet which models it can run';
  const hold = preflight(workflow, availability);
  return hold === null ? null : withDetails(`No model can run workflow "${workflow.title}" now: ${hold.reason}`, `Hold code: ${hold.code}`);
}

/**
 * `workflow` for one run on `model` alone: every enabled model step's models become that one route, so spill routing
 * has nothing else to pick. Only the run's snapshot takes it; the saved workflow is never written. An effort of
 * `default` is the runner's own, stored as none.
 */
function withOverride(workflow: Workflow, { effort, ...route }: StepSlotConfig): Workflow {
  const slot = effort === undefined || effort === 'default' ? route : { ...route, effort };
  return { ...workflow, steps: workflow.steps.map((step) => (step.enabled && isModelStepType(step.step_type) ? { ...step, models: [slot] } : step)) };
}

/** Why a one-off `model` cannot run now (unknown to the host, signed out, over quota, or an effort its runner lacks), or null. */
function overrideRejection(model: StepSlotConfig, snapshots: Snapshots, now: number): string | null {
  const availability = availabilityOf(snapshots, now);
  return availability && (overrideProblem(model, availability) ?? effortProblem(model, availability.subscriptions));
}

/** The artifact a `turn_artifact` notice names, when it is a kept report, design or Visual QA screenshot. */
function artifactOf(update: Readonly<Record<string, unknown>>): Artifact | null {
  if (update.sessionUpdate !== 'notice' || update.noticeKind !== 'turn_artifact' || typeof update.text !== 'string') return null;
  const { type, title, path } = JSON.parse(update.text) as Record<string, unknown>;
  return (type === 'report' || type === 'design' || type === 'screenshot') && typeof title === 'string' && typeof path === 'string' ? { type, title, path } : null;
}

/**
 * Keeps `artifact` in `kept` once per path: a design saved again or shown after `save_design`, as a `visual_qa` loop does,
 * replaces its entry in place rather than adding a second row for the same record.
 */
function keep(kept: Artifact[], artifact: Artifact): void {
  const at = kept.findIndex(({ path }) => path === artifact.path);
  if (at === -1) kept.push(artifact);
  else kept[at] = artifact;
}

/**
 * What the steps before handed on, as one section each in step order. What a later step cannot do without is always kept:
 * every heading, every `Kept <type> ...` record line and every approved gate's words. The prose between is cut to what room
 * is left, the newest step's first, so the whole is at most HANDOFF_MAX_BYTES. Empty before the first step.
 */
function handoffOf(prior: readonly Handed[], recordsDir: string, artifacts: readonly Artifact[] = []): string {
  if (!prior.length && !artifacts.length) return '';
  // Terminal summaries list saved paths once, including records from failed attempts. Dispatch
  // lines still carry records across a gate or restart when a triggered run has no chat card.
  const records = new Map(artifacts.map(each => [each.path, recordLine(each)]));
  const listed = new Set(artifacts.map(recordLine));
  const header = [`Records named below are kept under ${recordsDir}.`, ...records.values()].join('\n');
  const parts = prior.map(({ step, summary, model, failed }) => {
    // A side-by-side step is one section per model, headed by both, so the next step tells whose answer is whose.
    const title = `### ${step}${model ? ` (${model})` : ''}`;
    if (failed !== undefined) return { head: `${title}\nDid not answer: ${clip(failed.replace(/\s+/g, ' '), FAILED_LANE_BYTES)}`, prose: '' };
    const text = summary?.trim() || '(it said nothing)';
    const lines = text.split('\n');
    if (text.startsWith(GATE_APPROVED)) return { head: [title, text].join('\n'), prose: '' };
    const kept = lines.filter(line => isKeptLine(line) && !listed.has(line));
    return { head: [title, ...kept].join('\n'), prose: lines.filter((line) => !isKeptLine(line)).join('\n').trim() };
  });
  let room = HANDOFF_MAX_BYTES - bytes(header) - parts.reduce((sum, { head }) => sum + bytes(head) + 2, 0);
  const sections = parts.map(({ head }) => head);
  for (let at = parts.length - 1; at >= 0 && room > 1; at--) {
    const { prose } = parts[at]!;
    if (!prose) continue;
    const kept = clip(prose, room - 1);
    // Under 3 bytes of room, clip still answers its 3-byte ellipsis: stop rather than overflow into the final clip of the tail.
    if (bytes(kept) + 1 > room) break;
    sections[at] += `\n${kept}`;
    room -= bytes(kept) + 1;
  }
  return clip([header, ...sections].join('\n\n'), HANDOFF_MAX_BYTES);
}
/**
 * What the owner's revisions of one step left, oldest first: each earlier output of it and the feedback sent with it. When all of
 * it will not fit HANDOFF_MAX_BYTES the newest is kept whole and the oldest cut, so the redo always sees the latest feedback.
 */
function revisionsOf(history: readonly Handed[]): string {
  const heading = '## Earlier attempts the owner sent back';
  let room = HANDOFF_MAX_BYTES - bytes(heading) - 2;
  const parts: string[] = [];
  for (let at = history.length - 1; at >= 0 && room > 64; at--) {
    const { step, summary, model } = history[at]!;
    // A step sent back after running side by side left one answer per model: each keeps its model in its heading.
    const part = clip(`### ${step}${model ? ` (${model})` : ''}\n${summary?.trim() || '(it said nothing)'}`, room - 2);
    parts.unshift(part);
    room -= bytes(part) + 2;
  }
  return [heading, ...parts].join('\n\n');
}
const recordLine = ({ type, title, path }: Artifact): string => `Kept ${type} "${title}": ${path}`;
const isKeptLine = (line: string): boolean => /^Kept (report|design|screenshot) /.test(line);

export class PlaybookRunner {
  private readonly conn: SqlConnection;
  private readonly store: RuntimeStore;
  private readonly now: () => number;
  private readonly driving = new Map<string, Driven>();
  /** Each step session running now, by its id: its runner once up, and the records it kept. */
  private readonly sessions = new Map<string, { acp: AcpSession | null; readonly artifacts: Artifact[] }>();
  /** Each run's working copy being made or made, so concurrent lanes make it once. */
  private readonly copies = new Map<string, Promise<string>>();
  private closed = false;

  constructor(private readonly options: PlaybookRunnerOptions) {
    this.conn = options.conn;
    this.store = new RuntimeStore(options.conn);
    this.now = options.now ?? Date.now;
  }

  /** Starts a playbook run of workflow `slug` on `objective`, its card in chat `sessionId`; answers its id at once and runs it in the background. */
  run({ slug, objective, sessionId, initiatedBy, model }: RpcInput<'pipeline.runWorkflow'>): { runId: RunId } {
    return this.launch(slug, objective, initiatedBy, () => {
      if (!this.conn.prepare(OPEN_CHAT).get(sessionId)) throw new Error(`No open chat ${sessionId}`);
      return sessionId;
    }, undefined, model);
  }

  /**
   * Starts a playbook run trigger `triggerId` fired (stamped on the run as its `trigger_id`), its card in the project's
   * Lead chat when one is open (else in no chat). `onInserted` runs inside the transaction that adds the run, so what it
   * writes commits with the run, and what it throws leaves neither.
   */
  runTriggered({ slug, objective, context, triggerId, onInserted }: {
    slug: string; objective: string; context?: string; triggerId: TriggerId; onInserted: (runId: RunId, at: number) => void;
  }): { runId: RunId } {
    const chatOf = (): string | null => (this.conn.prepare(LEAD_CHAT).get() as { id: string } | undefined)?.id ?? null;
    return this.launch(slug, objective, 'trigger', chatOf, { triggerId, context, onInserted });
  }

  /**
   * Checks the workflow can run as a playbook now, then adds its run (and its card, in the chat `chatOf` names) in one
   * transaction with what the firing `trigger`'s `onInserted` writes, and drives it. Nothing is written when the check,
   * `chatOf` or `onInserted` throws.
   */
  private launch(
    slug: string, objective: string, initiatedBy: Starter, chatOf: () => string | null,
    trigger?: { readonly triggerId: TriggerId; readonly context?: string | undefined; readonly onInserted: (runId: RunId, at: number) => void },
    override?: StepSlotConfig,
  ): { runId: RunId } {
    if (this.closed) throw new Error('The engine is draining: nothing new is started');
    if (objective.length > OBJECTIVE_MAX_CHARS) throw new Error(`objective must be at most ${OBJECTIVE_MAX_CHARS} characters`);
    const full = withContext(objective, trigger);
    const snapshots = this.options.snapshots();
    const saved = snapshots.workflows?.workflows.find((each) => each.slug === slug);
    if (!saved) throw new Error(`This project has no workflow "${slug}"`);
    const workflow = override ? withOverride(saved, override) : saved;
    const problem = (override && overrideRejection(override, snapshots, this.now())) || playbookProblem(workflow, snapshots, this.now());
    if (problem) throw new Error(problem);
    const runId = randomUUID();
    if (!isId('run', runId)) throw new Error(`randomUUID gave a non-canonical id ${runId}`);
    const playbook: Playbook = { ...workflow, initiatedBy };
    const at = this.now();
    const insert = () => {
      const sessionId = chatOf();
      this.conn.prepare(ADD_RUN).run(runId, sessionId, trigger?.triggerId ?? null, full, JSON.stringify(playbook), workflow.id, workflow.slug, at, at);
      trigger?.onInserted(runId, at);
      this.conn.changed('runs', runId);
      this.saveCard({ ...this.freshCard({ runId, objective: full, playbook }), ...(trigger && { triggerId: trigger.triggerId }) }, at);
    };
    if (trigger && this.conn.db.isTransaction) {
      // The dispatcher owns settlement. advance reloads the run, so rollback leaves nothing to drive.
      insert();
      queueMicrotask(() => this.drive(runId));
    } else {
      this.conn.transaction(insert);
      this.drive(runId);
    }
    return { runId };
  }

  /** Whether `runId` is a playbook run. */
  owns(runId: string): boolean {
    return this.load(runId) !== undefined;
  }

  /** Stops an open playbook run: its step in flight ends interrupted, its copy is removed, and Lead hears of it when Lead started it and someone else stopped it. */
  async stop(runId: string, actor: StopActor): Promise<void> {
    if (this.load(runId)?.endedAt !== null) throw new Error(`Run ${runId} is no open playbook run`);
    const driven = this.driving.get(runId);
    if (driven) {
      driven.abort.abort(new Error(STOP_REASON[actor]));
      await driven.done;
    }
    await this.discardCopy(runId);
    const run = this.load(runId);
    if (run) this.finish(run, this.cardOf(run), 'stopped', STOP_REASON[actor]);
  }

  /** Drives every open playbook run not driven now: after a restart, each resumes at its first step not yet succeeded. Called once the host's snapshots are in. */
  resume(): void {
    for (const { id } of this.conn.prepare(OPEN_RUNS).all() as { id: string }[]) this.drive(id);
  }

  /** The watchdog reaped dispatch `dispatchId`: its step's runner is ended, and the step fails (or runs again while it has retries). */
  abort(dispatchId: string, reason: string): void {
    for (const driven of this.driving.values()) driven.steps.get(dispatchId)?.abort(new Error(reason));
  }

  /**
   * Writes `update` into playbook step session `sessionId`'s turn, keeping any report, design or screenshot it names as that step's
   * output; false for any other session.
   */
  post(sessionId: string, update: Readonly<Record<string, unknown>>): boolean {
    const live = this.sessions.get(sessionId);
    if (!live) return false;
    const artifact = artifactOf(update);
    if (artifact) keep(live.artifacts, artifact);
    live.acp?.post(update);
    return true;
  }

  /** Stops driving: each step in flight ends interrupted and its run stays open, to resume once the engine starts again. */
  async close(): Promise<void> {
    this.closed = true;
    const driven = [...this.driving.values()];
    for (const each of driven) each.abort.abort(new Error(DRAINED));
    await Promise.all(driven.map((each) => each.done));
  }

  private drive(runId: string): void {
    if (this.closed || this.driving.has(runId)) return;
    const driven: Driven = { abort: new AbortController(), steps: new Map(), done: Promise.resolve() };
    this.driving.set(runId, driven);
    driven.done = this.advance(runId, driven).catch(fail(`driving playbook ${runId}`)).finally(() => {
      if (this.driving.get(runId) === driven) this.driving.delete(runId);
    });
  }

  /** Runs the run's steps not yet succeeded, in order, until it completes, a step fails for good, or it is stopped or drained; its copy goes after. */
  private async advance(runId: string, driven: Driven): Promise<void> {
    const run = this.load(runId);
    if (!run || run.endedAt !== null) return;
    let card = this.cardOf(run);
    const mark = (name: string, change: Partial<Omit<CardStep, 'name' | 'type' | 'output'>>): void => {
      card = this.withLanes({ ...card, steps: card.steps.map((each) => (each.name === name ? { ...each, ...change } : each)) });
      this.conn.transaction(() => this.saveCard(card, this.now()));
    };
    const done = doneSteps(this.conn, runId);
    const doneNames = new Set(done.map((each) => each.step));
    if (card.steps.some((each) => doneNames.has(each.name) && each.status !== 'succeeded')) {
      card = { ...card, steps: card.steps.map((each) => (doneNames.has(each.name) ? { ...each, status: 'succeeded' } : each)) };
      this.conn.transaction(() => this.saveCard(card, this.now()));
    }
    for (const step of enabledSteps(run.playbook)) {
      if (doneNames.has(step.step_name)) continue;
      if (driven.abort.signal.aborted) return;
      if (step.step_type === 'gate') {
        // Release the run before parking: commit listeners may settle the gate at once, and that resume must start a fresh driver.
        this.driving.delete(runId);
        this.enterGate(run, card, step);
        return;
      }
      if (this.lostWorkspace(run)) {
        this.finish(run, card, 'failed', WORKSPACE_GONE, done);
        return await this.discardCopy(runId);
      }
      mark(step.step_name, { status: 'running', startedAt: this.now(), endedAt: null, runner: null, model: null, effort: null });
      const outcome = await this.runStep(run, step, done, driven, (sessionId, route) => {
        mark(step.step_name, { sessionId, runner: route.runner, model: route.model, effort: route.effort ?? null });
      });
      if (outcome === 'interrupted') {
        card = this.withLanes(card);
        this.conn.transaction(() => this.saveCard(card, this.now()));
        return;
      }
      if (outcome.kind === 'failed') {
        card = { ...card, steps: card.steps.map(each => each.name === step.step_name ? { ...each, artifacts: outcome.artifacts } : each) };
        this.finish(run, { ...this.withLanes(card), ...(outcome.cause && { cause: outcome.cause }) }, 'failed', outcome.reason, done);
        return await this.discardCopy(runId);
      }
      done.push(...outcome.handed);
      mark(step.step_name, { status: 'succeeded', artifacts: outcome.artifacts, endedAt: this.now() });
    }
    this.finish(run, card, 'completed', null, done);
    await this.discardCopy(runId);
  }

  /** Inbox reads the parked run directly. No dispatch or lease stays open during the wait. */
  private enterGate(run: Run, card: PlaybookCard, step: WorkflowStep): void {
    const at = this.now();
    this.conn.transaction(() => {
      if (Number(this.conn.prepare(PARK_RUN).run(at, run.runId).changes) === 0) return;
      this.conn.changed('runs', run.runId);
      const steps = card.steps.map((each) => (each.name === step.step_name ? { ...each, status: 'waiting' as const, startedAt: each.startedAt ?? at, endedAt: null } : each));
      this.saveCard({ ...card, state: 'awaiting_gate', steps }, at);
    });
  }

  /**
   * The owner's answer to the gate run `runId` waits at: approved, its `note` is handed to the steps after the gate and they carry
   * on; revised, the step before the gate runs again handed its earlier output and the `note`, and the run parks here once more;
   * else the run stops, as `stop` does it. Refused unless the run is parked at a gate, so a second answer finds nothing to settle;
   * given the gate and revision an answer was meant for (`expected`), also refused when the run is parked at another, so a card
   * for an earlier gate or revision never settles a later one.
   */
  async resolveGate(runId: string, approve: boolean, note?: string, revise = false, actor: StopActor = 'owner', expected?: ParkedGate): Promise<void> {
    this.assertParkedAt(runId, expected);
    if (note !== undefined && note.length > GATE_NOTE_MAX_CHARS) throw new Error(`note must be at most ${GATE_NOTE_MAX_CHARS} characters`);
    const trimmed = note?.trim() ?? '';
    if (revise) {
      if (approve) throw new Error('revise sends the step back: it cannot also approve the gate');
      if (!trimmed) throw new Error('revise needs a note saying what to change');
      this.conn.transaction(() => this.reviseStep(runId, trimmed));
      this.drive(runId);
      return;
    }
    if (!approve) {
      const { run, gate } = this.waitingGate(runId);
      this.finish(run, this.cardOf(run), 'stopped', trimmed ? `Stopped at ${gate.step_name}: ${trimmed}` : STOP_REASON[actor]);
      await this.discardCopy(runId);
      return;
    }
    this.conn.transaction(() => {
      const { run, gate } = this.waitingGate(runId);
      const at = this.now();
      // The gate counts as a succeeded step, so a restart resumes after it and the steps after it are handed the owner's words.
      const summary = trimmed ? `${GATE_APPROVED}\n\nOwner guidance:\n${trimmed}` : GATE_APPROVED;
      this.conn.prepare(UNPARK_RUN).run(at, runId);
      const { id } = this.store.openDispatch(runId, gate, at);
      this.store.finishDispatch(id, toEnd({ outcome: 'succeeded', summary }), at);
      this.conn.changed('runs', runId);
      const card = this.cardOf(run);
      const steps = card.steps.map((each) => (each.name === gate.step_name
        ? { ...each, status: 'succeeded' as const, endedAt: at, ...(trimmed ? { gateNote: clip(trimmed, CARD_TEXT_BYTES) } : {}) }
        : each));
      this.saveCard({ ...card, state: 'running', steps }, at);
    });
    this.drive(runId);
  }

  /** Throws unless run `runId` is parked at exactly `expected`, the gate and revision an owner's answer was meant for; any gate when none is given. */
  private assertParkedAt(runId: string, expected: ParkedGate | undefined): void {
    if (!expected) return;
    const parked = parkedGate(this.conn, runId);
    if (parked === null || parked.gateStep !== expected.gateStep || parked.revision !== expected.revision) {
      throw new Error(`Run ${runId} is no longer waiting at ${expected.gateStep} (revision ${expected.revision})`);
    }
  }

  /** Unparks the run and sends the step before its gate back: inside the caller's transaction, so a crash leaves it parked or fully sent back. */
  private reviseStep(runId: string, note: string): void {
    const { run, gate } = this.waitingGate(runId);
    const steps = enabledSteps(run.playbook);
    const gateAt = steps.findIndex((each) => each.step_name === gate.step_name);
    const targetAt = steps.slice(0, gateAt).findLastIndex((each) => each.step_type !== 'gate');
    if (targetAt < 0) throw new Error(`Gate ${gate.step_name} has no step before it to send back`);
    // Any gate between the step and this one was approved for the output now sent back, so it runs again as well.
    const redone = new Set(steps.slice(targetAt, gateAt + 1).map((each) => each.step_name));
    const at = this.now();
    this.conn.prepare(UNPARK_RUN).run(at, runId);
    // The gate's own dispatch holds the note; it, the step's output and any gate between end as `revised` in one statement, so none counts as done.
    const { id } = this.store.openDispatch(runId, gate, at);
    this.store.finishDispatch(id, toEnd({ outcome: 'succeeded', summary: `${GATE_REVISED}\n${note}` }), at);
    for (const { id: revised } of this.conn.prepare(REVISE_STEPS).all(at, runId, JSON.stringify([...redone])) as { id: string }[]) this.conn.changed('step_dispatches', revised);
    this.conn.changed('runs', runId);
    const card = this.cardOf(run);
    this.saveCard({
      ...card, state: 'running',
      steps: card.steps.map(({ gateNote, ...each }) => (redone.has(each.name)
        ? { ...each, lanes: undefined, status: 'pending' as const, artifacts: [], sessionId: null, startedAt: null, endedAt: null, runner: null, model: null, effort: null }
        : { ...each, ...(gateNote === undefined ? {} : { gateNote }) })),
    }, at);
  }

  /** Run `runId` and the gate step it is parked at; throws unless it is open and parked there. */
  private waitingGate(runId: string): { run: Run; gate: WorkflowStep } {
    const run = this.load(runId);
    if (!run || run.endedAt !== null) throw new Error(`Run ${runId} is no open playbook run`);
    const parked = parkedGate(this.conn, runId);
    if (!parked) throw new Error(`Run ${runId} is not waiting at a gate`);
    return { run, gate: parked.step };
  }

  /** Removes the run's copy once the run is over (completed, failed or stopped); an open run, drained or paused, keeps it. */
  private discardCopy(runId: string): Promise<void> {
    this.copies.delete(runId);
    return this.options.worktrees.removeForRun(runId).catch(fail(`removing playbook ${runId}'s copy`));
  }

  /**
   * Runs `step` once, and again on its next route while it has retries; interrupted when the run is stopped or drained.
   * `onSession` is told each model attempt's route and step session as it opens. A step with `parallelModels` runs its first
   * attempt as one round of that many models; the retries after a round where none answered are single-model.
   */
  private async runStep(
    run: Run, step: WorkflowStep, prior: readonly Handed[], driven: Driven, onSession: OnStepSession,
  ): Promise<'interrupted' | { kind: 'failed'; reason: string; cause: PlaybookFailureCause | undefined; artifacts: readonly Artifact[] } | { kind: 'succeeded'; handed: Handed[]; artifacts: readonly Artifact[] }> {
    const tried: StepSlotConfig[] = [];
    const artifacts: Artifact[] = [];
    let reason = 'Step failed';
    let cause: PlaybookFailureCause | undefined;
    for (let attempt = 0; attempt <= step.max_retries; attempt += 1) {
      const ended = await this.attempt(run, step, prior, driven, onSession, tried, attempt === 0 ? laneCount(step) : 1);
      if (ended === 'interrupted') return ended;
      for (const each of ended.artifacts) keep(artifacts, each);
      if (ended.kind === 'succeeded') return { ...ended, artifacts };
      reason = ended.reason;
      cause = ended.cause;
      if (ended.final) break;
      tried.push(...ended.routes);
    }
    return { kind: 'failed', reason, cause, artifacts };
  }

  /**
   * One attempt: `width` dispatches opened together, each on its own model (one tagged round when more than one), run side by side.
   * It succeeds when any answers, naming those that did not; once the run stops, every lane of the round ends interrupted (one that
   * had finished too), so a resume runs the round again whole and never takes one lane's answer for the step's.
   */
  private async attempt(
    run: Run, step: WorkflowStep, prior: readonly Handed[], driven: Driven, onSession: OnStepSession, tried: readonly StepSlotConfig[], width: number,
  ): Promise<'interrupted' | { kind: 'succeeded'; handed: Handed[]; artifacts: readonly Artifact[] } | { kind: 'failed'; reason: string; cause: PlaybookFailureCause | undefined; artifacts: readonly Artifact[]; final: boolean; routes: StepSlotConfig[] }> {
    const round = width > 1 ? randomUUID() : null;
    const at = this.now();
    const opened = this.conn.transaction(() => Array.from({ length: width }, (_, lane) => this.store.openDispatch(run.runId, step, at, round === null ? undefined : { round, lane, firstTry: true })));
    const title = renderSurface({ code: 'playbook.failed', params: { playbook: run.playbook.title, step: ownerLabel('step', step.step_name) } }).title;
    const peers: StepSlotConfig[] = [];
    // Each lane runs to its first await before the next starts, so a lane sees the routes its peers were just given.
    const lanes = await Promise.all(opened.map(async ({ id: dispatchId }, lane): Promise<Ran> => {
      const own = new AbortController();
      driven.steps.set(dispatchId, own);
      const signal = AbortSignal.any([driven.abort.signal, own.signal]);
      let ran: Ran;
      try {
        ran = step.step_type === 'command' ? await this.check(run, step, dispatchId, signal) : await this.model(run, step, dispatchId, prior, tried, signal, onSession, round === null ? undefined : { peers, lane });
      } catch (error) {
        ran = failed(reasonOf(error));
      } finally {
        driven.steps.delete(dispatchId);
      }
      if (ran.result.outcome === 'failed') {
        const { route, summary } = ran.result;
        const parsed = parseSurfaceDetails(stripAnsi(summary ?? 'Step failed'));
        const label = route ? routeLabel(route) : round === null ? null : `Model ${lane + 1}`;
        const details = [label, parsed.sentence, ...parsed.highlights, parsed.details].filter(Boolean).join('\n');
        const failure = step.step_type === 'command'
          ? encodeSurfaceDetails(title, parsed.details ?? parsed.sentence, parsed.highlights)
          : withDetails(title, clip(details, Math.floor(OUTPUT_MAX_BYTES / width)));
        ran = { ...ran, result: { ...ran.result, summary: failure } };
      }
      // A dispatch the watchdog already ended keeps how it recorded it.
      if (!driven.abort.signal.aborted) this.conn.transaction(() => this.store.finishDispatch(dispatchId, toEnd(ran.result), this.now()));
      return ran;
    }));
    if (driven.abort.signal.aborted) {
      const [ids, why] = [opened.map(({ id }) => id), reasonOf(driven.abort.signal.reason)];
      if (round === null) this.store.endDispatches(ids, 'interrupted', why, this.now());
      else this.conn.transaction(() => { this.store.interruptDispatches(ids, why, this.now()); for (const id of ids) this.conn.changed('step_dispatches', id); });
      return 'interrupted';
    }
    const artifacts = lanes.flatMap(lane => lane.artifacts);
    if (lanes.some(({ result }) => result.outcome === 'succeeded')) {
      const handed = lanes.map(({ result }, lane): Handed => {
        if (round === null) return { step: step.step_name, summary: result.summary ?? '' };
        const model = laneLabel({ round, lane, runner: result.route?.runner ?? null, model: result.route?.model ?? null })!;
        return result.outcome === 'succeeded' ? { step: step.step_name, summary: result.summary ?? '', model } : { step: step.step_name, summary: null, model, failed: result.summary ?? 'It failed' };
      });
      return { kind: 'succeeded', handed, artifacts };
    }
    const reason = round === null ? lanes[0]!.result.summary ?? title
      : withDetails(title, lanes.map(({ result }) => parseSurfaceDetails(result.summary ?? '').details).join('\n\n'));
    const cause = lanes.find(lane => lane.cause)?.cause;
    return { kind: 'failed', reason, cause, artifacts, final: lanes.every((each) => each.final), routes: lanes.flatMap(({ result }) => result.route ?? []) };
  }

  /** A `command` step: the project checks it names, in the run's copy or the repository, under a `test` lease. */
  private async check(run: Run, { checkNames }: WorkflowStep, dispatchId: DispatchId, signal: AbortSignal): Promise<Ran> {
    const deps = { conn: this.conn, blobs: this.options.blobs, worktrees: this.options.worktrees, now: this.now, ...(this.options.leases ? { leases: this.options.leases } : {}) };
    const ran = await runCheck(deps, await this.cwdOf(run), signal, () => this.store.heartbeat(dispatchId, this.now()), undefined, { checkNames });
    return { result: { outcome: ran.passed ? 'succeeded' : 'failed', summary: ran.summary, ...(ran.failureKind ? { failureKind: ran.failureKind } : {}) }, artifacts: [] };
  }

  /** A model step routed over its own slots , run under an `agent` lease. */
  private async model(
    run: Run, step: WorkflowStep, dispatchId: DispatchId, prior: readonly Handed[], tried: readonly StepSlotConfig[], signal: AbortSignal,
    onSession: OnStepSession, lane?: { readonly peers: StepSlotConfig[]; readonly lane: number },
  ): Promise<Ran> {
    const snap = this.options.snapshots();
    const availability = availabilityOf(snap, this.now());
    if (!availability) return { ...failed('The host has not said yet which models it can run'), cause: 'routing', final: true };
    const routed = routeStep({ workflowSlug: run.playbook.slug, step, tried: [...tried, ...(lane?.peers ?? [])] }, availability);
    if (routed.kind === 'hold') {
      const stepLabel = ownerLabel('step', step.step_name);
      return {
        ...failed(withDetails(`No model can run ${stepLabel} now: ${routed.hold.reason}`, `Hold code: ${routed.hold.code}`)),
        cause: 'routing', final: true,
      };
    }
    const { route } = routed;
    // Models are never repeated beside each other: with no other one left to run, this lane has nothing to do.
    if (lane?.peers.some((peer) => sameRoute(peer, route))) return failed(`No other model could run ${step.step_name} beside the others`);
    lane?.peers.push(route);
    const launch = runnerLaunch(route.runner, availability.subscriptions, secretEnvFor(snap.secrets, route.runner));
    if (typeof launch === 'string') return failed(launch, route);
    this.store.stampRoute(dispatchId, route);
    try {
      return await withLease(this.options.leases, 'agent', run.runId, ({ budget }) => this.turn(run, step, dispatchId, route, launch, prior, signal, budget, onSession, lane?.lane), signal);
    } catch (error) {
      return failed(reasonOf(error), route);
    }
  }

  /** One turn of a fresh ACP session, ended (and its runner gone) before this settles; a step working in the run's copy is contained by `budget`. */
  private async turn(
    run: Run, step: WorkflowStep, dispatchId: DispatchId, route: StepSlotConfig, launch: RunnerLaunch,
    prior: readonly Handed[], signal: AbortSignal, budget: ResourceBudget | undefined, onSession: OnStepSession, lane?: number,
  ): Promise<Ran> {
    const { conn, blobs } = this.options;
    const cwd = await this.cwdOf(run);
    const agent = stepIdentity(step);
    const sessionId = randomUUID();
    const live: { acp: AcpSession | null; artifacts: Artifact[] } = { acp: null, artifacts: [] };
    this.sessions.set(sessionId, live);
    // ACP can identify an auth rejection by RPC code even when its message is opaque.
    let rejected = false;
    const authCause = (error: unknown) => rejected || isAcpAuthError(error) ? { cause: 'auth' as const } : {};
    try {
      const external = await externalFor(this.options.externalMcp, 'playbook');
      const acp = await AcpSession.start({
        conn, blobs, spawn: this.options.spawn, tools: this.options.tools, toolBridge: launch.toolBridge, route, now: this.now, cwd, env: launch.launch.env, externalMcp: external.servers,
        dialect: dialectFor(launch.providerKey), agentName: agent.name, command: [launch.launch.command, ...launch.launch.args],
        caller: { role: 'worker', sessionId, dispatchId }, ...(run.playbook.usesWorktree && budget ? { budget } : {}),
        onAuthFailed: (runner, reason) => {
          rejected = true;
          this.options.onAuthFailed?.(runner, reason);
        },
        ...(this.options.onTurnUsage ? { onTurnUsage: this.options.onTurnUsage } : {}),
      }, signal);
      live.acp = acp;
      return await whileSession(acp, signal, async (): Promise<Ran> => {
        onSession(sessionId, route);
        const task = this.task(run, step, prior);
        recordDispatchHandoff(conn, blobs, dispatchId, { ...this.handoffClass(run, step, prior), text: task });
        const end = await acp.prompt(await promptOf(this.options, { sessionId, instructions: agent.instructions, task }), 'step');
        const usage = turnUsage(conn, dispatchId, end.usage);
        if (end.state === 'failed') return { ...authCause(end.stopReason), result: { outcome: 'failed', route, usage, summary: end.stopReason ?? 'The runner failed' }, artifacts: live.artifacts };
        const said = lastWords(new ChatReads(conn, (hash) => blobs.read(hash)), sessionId);
        const output = await this.output(run, step, dispatchId, said, live.artifacts, lane);
        return { result: { ...output, route, usage }, artifacts: live.artifacts };
      });
    } catch (error) {
      return { ...failed(reasonOf(error), route), ...authCause(error), artifacts: live.artifacts };
    } finally {
      this.sessions.delete(sessionId);
    }
  }

  /**
   * What a finished turn leaves, as its `output` asks: a verdict it gave, a design it saved, a report it kept (else its last
   * words kept as one), or its last words. Each step's output is kept on its dispatch, the records it kept named first.
   */
  private async output(run: Run, step: WorkflowStep, dispatchId: string, said: string, kept: Artifact[], lane?: number): Promise<StepResult> {
    const kind = stepOutputOf(step);
    const summary = (text: string) => clip([...kept.map(recordLine), text].filter(Boolean).join('\n'), OUTPUT_MAX_BYTES);
    if (kind === 'verdict') {
      const row = this.store.recordedVerdict(dispatchId);
      if (!row) return { outcome: 'failed', summary: `The reviewer gave no verdict${said ? `. Its last words: ${said}` : ''}` };
      const findings = row.findings ?? [];
      const text = [`Verdict: ${row.verdict}`, row.summary ?? '', ...findings.map((finding) => `- ${finding}`)].filter(Boolean).join('\n');
      return { outcome: 'succeeded', verdict: row.verdict, summary: summary(text), findings };
    }
    if (kind === 'design' && !kept.some((each) => each.type === 'design')) return { outcome: 'failed', summary: 'The step saved no design (artifact save_design)' };
    if ((kind === 'report' || kind === 'slices') && !kept.some((each) => each.type === 'report')) {
      if (!said) return { outcome: 'failed', summary: 'The step kept no report and said nothing to keep as one' };
      const title = `${run.playbook.title} ${step.step_name} ${run.runId.slice(0, 8)}${laneSuffix(lane)}`;
      keep(kept, { type: 'report', title, path: await keepRecord(this.conn, this.options.recordsDir, 'report', title, `# ${title}\n\n${said}\n`, lane) });
    }
    return { outcome: 'succeeded', summary: summary(said) };
  }

  /** What `step` is handed: the plan first, the owner's note after a gate or a send-back, else what the step before it left. */
  private handoffClass(run: Run, step: WorkflowStep, prior: readonly Handed[]): { kind: DispatchHandoffKind; fromStep: string | null } {
    const fromStep = prior.at(-1)?.step ?? null;
    // A send-back wins even for the first step, whose redo has nothing before it but the owner's note.
    if (this.revisionsFor(run, step) !== '') return { kind: 'gate_note', fromStep };
    if (prior.length === 0) return { kind: 'plan', fromStep: null };
    const steps = enabledSteps(run.playbook);
    const before = steps[steps.findIndex((each) => each.step_name === step.step_name) - 1];
    return { kind: before?.step_type === 'gate' ? 'gate_note' : 'step_output', fromStep };
  }

  /** What a model step is asked: the playbook's objective, what the steps before handed on, and its own step with how it says it is done. */
  private task(run: Run, step: WorkflowStep, prior: readonly Handed[]): string {
    const kind = stepOutputOf(step);
    const ask = kind === 'verdict'
      ? `Review what the steps before handed on against the objective.${briefOf(step)}\n\nThen give exactly one verdict with the relay \`verdict\` tool: `
        + 'approve, approve_with_fixes, changes_needed or needs_decision, with your `summary` and each of your `findings` (text, file, line, severity).'
      : `Do step "${step.step_name}" of this playbook.${briefOf(step)}\n\n${kind === 'code' ? CODE_DONE : OUTPUT_DONE[kind]}`;
    const handoff = handoffOf(prior, this.options.recordsDir);
    const revisions = this.revisionsFor(run, step);
    return [
      `# Playbook: ${run.playbook.title}`, `## Objective\n\n${run.objective}`, ...(handoff ? [`## Handed on by the steps before\n\n${handoff}`] : []),
      ...(revisions ? [revisions] : []), `# Step\n\n${ask}`,
    ].join('\n\n');
  }

  /** What the owner sent `step` back with so far (its earlier outputs and their notes, kept on the step and the gates right after it); empty when never sent back. */
  private revisionsFor(run: Run, step: WorkflowStep): string {
    const steps = enabledSteps(run.playbook);
    const names = new Set([step.step_name]);
    for (const each of steps.slice(steps.findIndex((other) => other.step_name === step.step_name) + 1)) {
      if (each.step_type !== 'gate') break;
      names.add(each.step_name);
    }
    type Revised = Parameters<typeof laneLabel>[0] & { readonly step: string; readonly summary: string | null };
    const history = (this.conn.prepare(REVISED_STEPS).all(run.runId) as unknown as Revised[]).filter((each) => names.has(each.step))
      .map(({ step: name, summary, ...lane }): Handed => { const model = laneLabel(lane); return model === undefined ? { step: name, summary } : { step: name, summary, model }; });
    return history.length === 0 ? '' : revisionsOf(history);
  }

  /** Where the run works and who hears of it, as the chat that owns it stands now. */
  private contextOf(runId: string) {
    return resolveSessionExecutionContext(this.conn, this.options.worktrees, this.sessionOf(runId));
  }

  /** Whether the run works in its chat's workspace and that workspace is gone; a run with its own copy never does. */
  private lostWorkspace(run: Run): boolean {
    return !run.playbook.usesWorktree && this.contextOf(run.runId).missingWorkspace;
  }

  /**
   * Where the run's steps work: its own copy when its workflow uses one (made the first time a step needs it), else the
   * owning chat's folder. Throws when that chat's workspace is gone.
   */
  private async cwdOf(run: Run): Promise<string> {
    const { worktrees } = this.options;
    if (!run.playbook.usesWorktree) {
      const { workingDir, missingWorkspace } = this.contextOf(run.runId);
      if (missingWorkspace) throw new Error(WORKSPACE_GONE);
      return workingDir;
    }
    // Side-by-side models ask at once: they share the one copy being made rather than each making one.
    let copy = this.copies.get(run.runId);
    if (!copy) {
      copy = (async () => (worktrees.buildFor(run.runId) ?? await worktrees.createBuild(run.runId, `relay/playbook-${run.runId.slice(0, 8)}`)).path)();
      this.copies.set(run.runId, copy);
      copy.catch(() => this.copies.delete(run.runId));
    }
    return copy;
  }

  /** Only the transaction that ends the run may publish its outcome. */
  private finish(run: Run, card: PlaybookCard, state: RunState, error: string | null, done: readonly Handed[] = []): void {
    const at = this.now();
    const settled: PlaybookCard = {
      ...card, state, error: error === null ? null : clipCardError(error),
      steps: card.steps.map((each) => (each.status === 'running' || each.status === 'waiting' ? { ...each, status: state === 'stopped' ? 'stopped' : 'failed', endedAt: at } : each)),
    };
    const { runId } = run;
    let endedId: string | null = null;
    const commit = (publish?: () => void) => this.conn.transaction(() => {
      const row = this.conn.prepare(END_RUN).get(state, at, runId, settled.cause ?? null);
      if (!row) return;
      endedId = String(row.id);
      this.conn.changed('runs', runId);
      this.saveCard(settled, at);
      publish?.();
    });
    if (state === 'stopped') return commit();

    const head = `Playbook "${run.playbook.title}" (run ${runId}) ${state}${settled.error === null ? '.' : `: ${parseSurfaceDetails(settled.error).sentence}`}`;
    const left = handoffOf(done, this.options.recordsDir, settled.steps.flatMap(step => step.artifacts));
    const summary = left ? `${head}\n\n${left}` : head;
    const { kind, sessionId } = this.contextOf(runId);
    // A chat that can no longer be woken must not swallow the outcome: Lead hears it instead.
    if (kind === 'conversation' && conversationListener(this.conn).revision(sessionId!) !== null) {
      return commit(() => captureMail(this.conn, { kind: `playbook.${state}`, scope: 'conversation' }, runId,
        { eventKey: runId, to: sessionId!, body: summary, at }, this.options.blobs));
    }
    const events = new DomainEventsStore(this.conn, this.options.blobs);
    events.withPrepared({
      kind: `playbook.${state}`, scope: 'lead', subject: runId, occurrence: runId, occurredAt: at, schemaVersion: 1,
      payload: { summary },
    }, { expected: runId, current: () => endedId }, record => commit(() => record([leadTarget])));
  }

  private load(runId: string): Run | undefined {
    const row = this.conn.prepare(RUN).get(runId) as (Omit<Run, 'playbook'> & { playbook: string }) | undefined;
    return row && { ...row, playbook: JSON.parse(row.playbook) as Playbook };
  }

  /** The card with each step that ran side by side carrying its latest round's lanes, read from its dispatches (one query for the run). */
  private withLanes(card: PlaybookCard): PlaybookCard {
    const attempts = this.conn.prepare(LANE_ATTEMPTS).all(card.runId) as unknown as (Parameters<typeof roundOf>[0][number] & Parameters<typeof lanesOf>[0][number])[];
    return {
      ...card,
      steps: card.steps.map((each) => ({ ...each, lanes: lanesOf(roundOf(attempts, each.name)) })),
    };
  }

  private sessionOf(runId: string): string | null {
    return (this.conn.prepare(RUN_CHAT).get(runId) as { sessionId: string | null } | undefined)?.sessionId ?? null;
  }

  private freshCard({ runId, objective, playbook }: Pick<Run, 'runId' | 'objective' | 'playbook'>): PlaybookCard {
    return {
      runId, workflowSlug: playbook.slug, title: playbook.title, objective: clip(objective, CARD_TEXT_BYTES), initiatedBy: playbook.initiatedBy, state: 'running',
      steps: enabledSteps(playbook).map((step) => ({ name: step.step_name, type: step.step_type, output: stepOutputOf(step), status: 'pending', artifacts: [], sessionId: null, startedAt: null, endedAt: null })),
      error: null,
    };
  }

  /** The run's card as last written (what its finished steps kept included), or a fresh one when its chat has none. */
  private cardOf(run: Run): PlaybookCard {
    const sessionId = this.sessionOf(run.runId);
    const row = sessionId === null ? undefined : this.conn.prepare(CARD).get(sessionId, playbookCardKey(run.runId)) as { payload: string | null } | undefined;
    return row?.payload ? JSON.parse((JSON.parse(row.payload) as { text: string }).text) as PlaybookCard : this.freshCard(run);
  }

  /** Writes the run's card whole into the chat that owns the run now, inside the caller's transaction; nowhere once it has none. */
  private saveCard(card: PlaybookCard, at: number): void {
    const sessionId = this.sessionOf(card.runId);
    if (sessionId === null) return;
    saveNoticeCard(this.conn, sessionId, playbookCardKey(card.runId), { noticeKind: 'playbook_run', state: card.state, text: JSON.stringify(card) }, at);
  }
}
