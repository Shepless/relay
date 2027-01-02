import { isId, type DispatchId, type MilestoneId, type RunId, type SessionId, type SliceId, type TriggerId } from '../ids';
import { LIFECYCLE_STATES } from '../lifecycle';
import {
  EFFORTS,
  FAILURE_POLICIES,
  isValidRunnerId,
  SLICE_KINDS,
  SPEEDS,
  STEP_OUTPUT_KINDS,
  STEP_TYPES,
  WORKFLOW_KINDS,
  type StepSlotConfig,
  type Workflow,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../pipeline';
import { anyOf, array, boolean, branded, discriminated, literal, nullable, number, object, oneOf, optional, string, type Schema } from '../schema';
import { ATTACHMENT_NOTE_MAX_CHARS, isRecordPath } from '../records';
import { HOLD_CODES, type HoldCode, type SliceHold } from '../slice-status';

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
export const dispatchId = branded('dispatch id', (value: string): value is DispatchId => isId('dispatch', value));
export const triggerId = branded('trigger id', (value: string): value is TriggerId => isId('trigger', value));

/** A name, path or other text that may not be empty. */
export const name = string(1);
/** Epoch milliseconds. */
export const timestamp = number({ integer: true, min: 0 });
export const count = number({ integer: true, min: 0 });
/** A backlog item's address in whichever source it lives in (`Key` in `work.ts`); `namespace` is '' when the source has one board. */
export const workKey = object({ source: name, namespace: string(), remoteId: name });

/** A record a playbook step kept: a report, a design or a Visual QA screenshot, by its path under the project's records. */
export const keptRecord = object({ type: oneOf(['report', 'design', 'screenshot']), title: name, path: name });
/** One model's lane of a playbook step that ran several side by side: its transcript, what it reported and the records it kept. */
export const parallelLane = object({
  lane: count,
  state: oneOf(['running', 'succeeded', 'failed', 'interrupted', 'revised']),
  sessionId: nullable(sessionId),
  runner: optional(name), model: optional(string()), summary: optional(string()),
  artifacts: array(keptRecord),
});
/** How hard the host is pressed, from idle headroom to a hard floor. */
const PRESSURE_LEVELS = ['normal', 'elevated', 'saturated', 'critical'] as const;
export const pressureLevel = oneOf(PRESSURE_LEVELS);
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

/** An action aimed at one slice, or at one milestone: a procedure with further targets adds them beside these two. */
export const toSlice = object({ target: literal('slice'), sliceId });
export const toMilestone = object({ target: literal('milestone'), milestoneId });

/** Which slice or milestone an action is aimed at. */
export const sliceOrMilestone = discriminated('target', toSlice, toMilestone);

/** A project file's path (`isRecordPath`): "docs/x.md", "designs/x.html", "reports/x.md", "qa/x.png" or "uploads/x". */
export const recordPath = branded('record path (docs/*.md, designs/*.html, reports/*.md, qa/*.png, qa/*.jpg or uploads/*)', (value: string): value is string => isRecordPath(value));
/** What to take from an attached record, in at most `ATTACHMENT_NOTE_MAX_CHARS` characters (code points, as SQLite counts them). */
export const attachmentNote = branded(`note of at most ${ATTACHMENT_NOTE_MAX_CHARS} characters`, (value: string): value is string => [...value].length <= ATTACHMENT_NOTE_MAX_CHARS);

/** A kept record attached to a milestone or slice: where it lives, what kind it is (its folder's), and what to take from it ('' when no note). */
export const recordAttachment = object({ path: recordPath, kind: oneOf(['doc', 'design', 'report', 'screenshot', 'upload']), note: string() });
/** A record a slice is built from: its own, or inherited from its milestone (`source`). */
export const sliceAttachment = object({ ...recordAttachment.shape, source: oneOf(['slice', 'milestone']) });

/** One ordered fallback model of a workflow step. */
export const stepSlotConfig: Schema<StepSlotConfig> = object({ runner, model: name, effort: optional(effort), speed: optional(speed) });

const workflowStep: Schema<WorkflowStep> = object({
  step_name: name,
  step_type: stepType,
  role: optional(nullable(name)),
  adapter: nullable(name),
  enabled: boolean(),
  models: array(stepSlotConfig),
  max_retries: count,
  timeout_ms: nullable(number({ integer: true, min: 1 })),
  idle_timeout_ms: nullable(number({ integer: true, min: 1 })),
  checkBeforeMerge: optional(boolean()),
  checkNames: optional(array(string())),
  token_or_cost_cap: optional(number({ min: 0 })),
  brief: optional(string()),
  output: optional(oneOf(STEP_OUTPUT_KINDS)),
  parallelModels: optional(anyOf(literal(1), literal(2), literal(3))),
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

/** What each structured hold carries beyond its code, for `holdDetail`. */
const noModelFields = {
  workflowSlug: name,
  stepName: name,
  stepType,
  missingSlots: array(object({ runner, model: name, reason: oneOf(['unconfigured', 'signed_out', 'unavailable', 'over_quota']) })),
};
const noReviewerFields = { workflowSlug: name, stepName: name, builderFamily: name, configuredCount: count };
const needsDecisionFields = { dispatchId, summary: string(), findings: array(string()) };
const escalationFields = {
  findings: optional(array(string())),
  stepName: name, attempts: count, lastError: string(), budgetCapReached: optional(literal(true)),
  repeatedClass: optional(object({ lane: oneOf(['check', 'review']), key: name })),
};
const quotaFields = { runners: array(runner), earliestResetAt: nullable(timestamp) };
const baselineFields = { commitId: name, summary: string() };

const signOffDestination = discriminated(
  'mode',
  object({ mode: literal('no_merge') }),
  object({ mode: literal('direct'), branch: nullable(name) }),
  object({ mode: literal('pull_request'), branch: nullable(name), autoMerge: boolean() }),
  object({ mode: literal('milestone_branch'), milestoneId: name, code: nullable(name), branch: nullable(name) }),
  object({ mode: literal('pr_fix'), number: count, branch: name }),
);

/** Why a slice is held: one of the contract's `HOLD_CODES`. */
export const holdCode = oneOf(HOLD_CODES);
/** A slice's one active hold: its code, plain words for the owner, and when it began. */
export const sliceHold: Schema<SliceHold> = object({ code: holdCode, reason: name, since: timestamp });
const detailCode = <C extends HoldCode>(code: C) => literal(code);

export const signOffDetail = object({
  code: detailCode('owner_requested'),
  kind: literal('checks_sign_off'),
  destination: signOffDestination,
  expectedHold: object({
    runId, code: detailCode('owner_requested'), since: timestamp, revision: count,
    checkedTip: nullable(name), destination: signOffDestination, evidenceHash: name,
  }),
  checks: array(object({
    checkId: name, text: name, proof: string(), status: oneOf(['failed', 'unruled']),
    reason: nullable(string()), ruledBy: nullable(string()), ruledAt: nullable(timestamp),
  })),
});

/** A hold's structured detail, keyed by its unified code, for a screen to act on; a hold without one has words only. */
export const holdDetail = discriminated(
  'code',
  signOffDetail,
  object({ code: detailCode('no_model'), ...noModelFields }),
  object({ code: detailCode('no_reviewer'), ...noReviewerFields }),
  object({ code: detailCode('needs_decision'), ...needsDecisionFields }),
  object({ code: detailCode('escalation_exhausted'), ...escalationFields }),
  object({ code: detailCode('quota'), ...quotaFields }),
  object({ code: detailCode('baseline_failing'), ...baselineFields }),
  object({ code: detailCode('check_did_not_run'), stepName: name, lastError: string() }),
  object({ code: detailCode('merge_failed'), files: array(name), lastError: string() }),
);
