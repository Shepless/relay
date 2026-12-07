import { isId, type DispatchId, type MilestoneId, type RunId, type SessionId, type SliceId } from '../ids';
import { HOLD_KINDS, LIFECYCLE_STATES } from '../lifecycle';
import {
  EFFORTS,
  FAILURE_POLICIES,
  isValidRunnerId,
  SLICE_KINDS,
  SPEEDS,
  STEP_TYPES,
  WORKFLOW_KINDS,
  type StepSlotConfig,
  type Workflow,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../pipeline';
import { array, boolean, branded, discriminated, literal, nullable, number, object, oneOf, optional, string, type Schema } from '../schema';

/** One RPC procedure: what it takes and what it gives back, both checked at runtime. */
export interface Procedure<I, O> {
  readonly input: Schema<I>;
  readonly output: Schema<O>;
}

export const procedure = <I, O>(input: Schema<I>, output: Schema<O>): Procedure<I, O> => ({ input, output });

export const sliceId = branded('slice id', (value: string): value is SliceId => isId('slice', value));
export const milestoneId = branded('milestone id', (value: string): value is MilestoneId => isId('milestone', value));
export const runId = branded('run id', (value: string): value is RunId => isId('run', value));
export const sessionId = branded('session id', (value: string): value is SessionId => isId('session', value));
const dispatchId = branded('dispatch id', (value: string): value is DispatchId => isId('dispatch', value));

/** A name, path or other text that may not be empty. */
export const name = string(1);
/** Epoch milliseconds. */
export const timestamp = number({ integer: true, min: 0 });
export const count = number({ integer: true, min: 0 });
/** How many rows a read may answer with at most. */
export const limit = number({ integer: true, min: 1 });

/**
 * The window of a read that grows with history: rows older than `before` (a row id or time, as the procedure says), at
 * most `limit` of them. Its answer says whether there are `more`.
 */
export const page = { before: optional(count), limit: optional(limit) };

/** A shared object schema seen only as the value it checks, so modules that reuse it need not name its shape. */
const shared = <T>(schema: Schema<T>): Schema<T> => schema;

/** No arguments. */
export const none = shared(object({}));
/** An action that succeeded and has nothing to report beyond that. */
export const done = shared(object({ ok: literal(true) }));

/** The subscription a chat or workflow step runs on: a built-in runner or any valid custom slug. */
export const runner = branded('runner id', isValidRunnerId);
export const effort = oneOf(EFFORTS);
export const speed = oneOf(SPEEDS);
export const workflowKind = oneOf(WORKFLOW_KINDS);
export const sliceKind = oneOf(SLICE_KINDS);
const stepType = oneOf(STEP_TYPES);

/** How a passing, failing or not-yet-run check stands. */
export const standing = oneOf(['passing', 'failing', 'unknown']);

export const lifecycleState = oneOf(LIFECYCLE_STATES);
export const holdKind = nullable(oneOf(HOLD_KINDS));

/** An action aimed at one slice, or at one milestone: a procedure with further targets adds them beside these two. */
export const toSlice = object({ target: literal('slice'), sliceId });
export const toMilestone = object({ target: literal('milestone'), milestoneId });

/** Which slice or milestone an action is aimed at. */
export const sliceOrMilestone = discriminated('target', toSlice, toMilestone);

/** One changed file in a diff. */
export const fileChange = shared(object({
  path: name,
  status: oneOf(['added', 'modified', 'deleted', 'renamed']),
  additions: count,
  deletions: count,
}));

/** One ordered fallback model of a workflow step. */
export const stepSlotConfig: Schema<StepSlotConfig> = object({ runner, model: name, effort: optional(effort), speed: optional(speed) });

const workflowStep: Schema<WorkflowStep> = object({
  step_name: name,
  step_type: stepType,
  role: nullable(name),
  adapter: nullable(name),
  enabled: boolean(),
  models: array(stepSlotConfig),
  max_retries: count,
  timeout_ms: number({ integer: true, min: 1 }),
  idle_timeout_ms: nullable(number({ integer: true, min: 1 })),
  token_or_cost_cap: optional(number({ min: 0 })),
});

const workflowFields = {
  slug: name,
  title: name,
  kind: workflowKind,
  usesWorktree: boolean(),
  onFailure: oneOf(FAILURE_POLICIES),
  steps: array(workflowStep),
};

/** A workflow as a save carries it, keyed by slug: the server assigns its id and whether it is built in. */
export const workflowDefinition: Schema<WorkflowDefinition> = object(workflowFields);
/** One stored Delivery, Thinking or Release workflow. */
export const workflowSchema: Schema<Workflow> = object({ id: name, builtIn: boolean(), ...workflowFields });

/** A model as the host's catalog has it, and whether its last probe found it available. */
export const modelAvailability = shared(object({ runner, model: name, available: boolean() }));

/** An agent's role behaviour: what it is told, whether it may only look, its tools and knowledge packs. No model, tier or effort. */
export const agentBehavior = { role: name, instructions: string(), readOnly: boolean(), tools: array(name), knowledgePacks: array(name) };

/** Every code a held slice's reason can carry: the one list `holdReason` and the plan's `holdCode` share. */
export const HOLD_REASON_CODES = [
  'no_available_model',
  'no_cross_family_reviewer',
  'needs_decision',
  'escalation_exhausted',
  'quota_exhausted',
  'baseline_failing',
  'owner_requested',
] as const;
type HoldReasonCode = (typeof HOLD_REASON_CODES)[number];
export const holdReasonCode = oneOf(HOLD_REASON_CODES);
const reasonCode = <C extends HoldReasonCode>(code: C) => literal(code);

/** Why a held slice waits, in a form a screen can act on (pick a model and resume, decide, or read the failure). */
export const holdReason = discriminated(
  'code',
  object({
    code: reasonCode('no_available_model'),
    workflowSlug: name,
    stepName: name,
    stepType,
    missingSlots: array(object({ runner, model: name, reason: oneOf(['unconfigured', 'signed_out', 'unavailable', 'over_quota']) })),
  }),
  object({ code: reasonCode('no_cross_family_reviewer'), workflowSlug: name, stepName: name, builderFamily: name, configuredCount: count }),
  object({ code: reasonCode('needs_decision'), dispatchId, summary: string(), findings: array(string()) }),
  object({ code: reasonCode('escalation_exhausted'), stepName: name, attempts: count, lastError: string() }),
  object({ code: reasonCode('quota_exhausted'), runners: array(runner), earliestResetAt: nullable(timestamp) }),
  object({ code: reasonCode('baseline_failing'), commitId: name, summary: string() }),
  object({ code: reasonCode('owner_requested'), message: string() }),
);
