/** The built-in AI tools, each also the id of its built-in subscription: `claude`, `agy` (Antigravity) or `codex`. */
export const RUNNERS = ['claude', 'agy', 'codex'] as const;
export type BuiltInRunner = (typeof RUNNERS)[number];

/** A subscription id, which is the runner a session runs on: lowercase letters, digits, `_` or `-`, 1–64 characters. */
const RUNNER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Any configured subscription's id: a built-in runner or a custom ACP tool such as `opencode` or `claude-work`. */
export type RunnerKind = string;

export function isValidRunnerId(value: unknown): value is RunnerKind {
  return typeof value === 'string' && RUNNER_ID_PATTERN.test(value);
}

/**
 * How hard a model thinks: `default` is the runner's own; which of the rest a runner takes is what its subscription
 * advertises as its `thought_level` option (Claude and Codex offer `xhigh` and `max` on some models; others fewer).
 */
export const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const SPEEDS = ['standard', 'fast'] as const;

/** What a workflow step does. Flat rows, no scripting: the engine's table runner gives each type its meaning. */
export const STEP_TYPES = ['agent', 'command', 'review', 'repair', 'gate', 'merge'] as const;
type StepType = (typeof STEP_TYPES)[number];

/**
 * What a model step leaves behind, so its task says how to hand it in: nothing beyond its reply, a written report, a
 * mock-up, a review verdict, proposed slices, or committed code. Only a review step gives a verdict.
 */
export const STEP_OUTPUT_KINDS = ['none', 'report', 'design', 'verdict', 'slices', 'code'] as const;
export type StepOutputKind = (typeof STEP_OUTPUT_KINDS)[number];
/** The longest playbook brief a step may carry. */
export const STEP_BRIEF_MAX_CHARS = 4000;

/** `delivery` builds a slice and merges it; `thinking` analyses and never merges; `release` publishes a milestone. */
export const WORKFLOW_KINDS = ['delivery', 'thinking', 'release'] as const;
type WorkflowKind = (typeof WORKFLOW_KINDS)[number];

/** What happens when a step still fails after its retries: repair, then at most one replan; repair only; or ask the owner. */
export const FAILURE_POLICIES = ['repair_then_replan', 'repair_only', 'pause_owner'] as const;
type FailurePolicy = (typeof FAILURE_POLICIES)[number];

/**
 * How a failed dispatch failed, as `step_dispatches.failure_kind` records it:
 * a check that failed, did not run or timed out; a merge that conflicted or found nothing to build; a repair that
 * strayed out of scope; and a runner that ended with no verdict or errored. The last two are runner aborts:
 * they say nothing of the code, so a review that ends that way switches route instead of repairing.
 */
export const FAILURE_KINDS = [
  'tests_failed', 'did_not_run', 'timed_out', 'merge_conflict', 'empty_build', 'scope_violation',
  'no_verdict', 'runner_error',
] as const;
export type StepFailureKind = (typeof FAILURE_KINDS)[number];
/** The failure kinds that are a runner aborting, not a verdict on the work. */
export const RUNNER_ABORT_KINDS = ['no_verdict', 'runner_error'] as const satisfies readonly StepFailureKind[];

/** Slice kinds, 1:1 with the built-in slice-capable workflow slugs (the four delivery workflows). */
export const SLICE_KINDS = ['feature', 'bugfix', 'docs', 'revert'] as const;

export const BUILT_IN_WORKFLOW_SLUGS = [
  'feature', 'bugfix', 'docs', 'revert',
  'research', 'architecture', 'ui_design',
  'release',
] as const;
type BuiltInWorkflowSlug = (typeof BUILT_IN_WORKFLOW_SLUGS)[number];

/** A reviewer's verdict; `needs_decision` always skips repair and replan and goes to the owner. */
export const REVIEW_VERDICTS = ['approve', 'approve_with_fixes', 'changes_needed', 'needs_decision'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** One ordered fallback model on a model-bearing step; an omitted effort or speed means the runner's default. */
export interface StepSlotConfig {
  readonly runner: RunnerKind;
  readonly model: string;
  readonly effort?: (typeof EFFORTS)[number];
  readonly speed?: (typeof SPEEDS)[number];
}

/** One flat step. Model steps (`agent`, `review`, `repair`) own `models`; adapter steps own `adapter`. */
export interface WorkflowStep {
  readonly step_name: string;
  readonly step_type: StepType;
  /** Retained only so historical rows still parse: execution ignores it and built-in steps omit it. */
  readonly role?: string | null;
  readonly adapter: string | null;
  /** A disabled step keeps its models but is skipped by the runner and by pre-dispatch preflight. */
  readonly enabled: boolean;
  readonly models: readonly StepSlotConfig[];
  readonly max_retries: number;
  readonly timeout_ms: number;
  readonly idle_timeout_ms: number | null;
  readonly token_or_cost_cap?: number;
  /** A model step's playbook: extra instructions its task carries. Absent: none. */
  readonly brief?: string;
  /** What a model step leaves behind. Absent: what its step type and worktree imply. */
  readonly output?: StepOutputKind;
}

/** The steps of `workflow` a run executes: those not disabled. */
export const enabledSteps = (workflow: Pick<WorkflowDefinition, 'steps'>): WorkflowStep[] => workflow.steps.filter((step) => step.enabled);

/** What a step leaves behind: nothing for an adapter step (`command`, `gate`), else what it names, else a review's verdict or a report. */
export const stepOutputOf = (step: WorkflowStep): StepOutputKind =>
  step.adapter !== null ? 'none' : step.output ?? (step.step_type === 'review' ? 'verdict' : 'report');

/** The key of a Playbook run's progress card (a `notice` item) in the chat it was started from. */
export const playbookCardKey = (runId: string): string => `playbook:${runId}`;

/** A workflow as the owner defines it, keyed by `slug`: what a save carries. */
export interface WorkflowDefinition {
  readonly slug: string;
  readonly title: string;
  readonly kind: WorkflowKind;
  readonly usesWorktree: boolean;
  readonly onFailure: FailurePolicy;
  readonly steps: readonly WorkflowStep[];
}

/** One stored Delivery, Thinking or Release workflow. */
export interface Workflow extends WorkflowDefinition {
  readonly id: string;
  readonly builtIn: boolean;
}

export const isModelStepType = (type: StepType): boolean => type === 'agent' || type === 'review' || type === 'repair';

const NO_CODE_OUTPUTS: readonly StepOutputKind[] = ['report', 'design', 'slices', 'none'];
const DELIVERY_OUTPUTS: readonly StepOutputKind[] = ['code', ...NO_CODE_OUTPUTS];
const THINKING_WORKTREE_OUTPUTS: readonly StepOutputKind[] = ['report', 'design', 'slices', 'code', 'none'];
const RELEASE_OUTPUTS: readonly StepOutputKind[] = ['report', 'none'];

/**
 * What a model step may leave behind: a review gives its verdict and a repair commits code; any other step's choices
 * follow its workflow, and `code` needs a worktree to commit in. The one rule validation and the canvas both read.
 */
export function allowedStepOutputs(kind: WorkflowKind, stepType: StepType, usesWorktree = kind === 'delivery'): readonly StepOutputKind[] {
  if (stepType === 'review') return ['verdict'];
  if (stepType === 'repair') return ['code'];
  if (kind === 'release') return RELEASE_OUTPUTS;
  if (!usesWorktree) return NO_CODE_OUTPUTS;
  return kind === 'delivery' ? DELIVERY_OUTPUTS : THINKING_WORKTREE_OUTPUTS;
}

/** Whether a workflow ends in a merge. Read from its enabled steps, so the fact is stated once. */
export function workflowMerges(workflow: Pick<WorkflowDefinition, 'steps'>): boolean {
  return workflow.steps.some((step) => step.enabled && step.step_type === 'merge');
}

const MINUTE = 60_000;

function modelStep(
  step_name: string, step_type: 'agent' | 'review' | 'repair', max_retries: number, wall: number, idle: number, brief?: string, output?: StepOutputKind,
): WorkflowStep {
  const step: WorkflowStep = { step_name, step_type, adapter: null, enabled: true, models: [], max_retries, timeout_ms: wall * MINUTE, idle_timeout_ms: idle * MINUTE };
  return { ...step, ...(brief === undefined ? {} : { brief }), ...(output === undefined ? {} : { output }) };
}

function adapterStep(
  step_name: string, step_type: 'command' | 'gate' | 'merge', adapter: string, enabled: boolean, max_retries: number, wall: number,
): WorkflowStep {
  return { step_name, step_type, adapter, enabled, models: [], max_retries, timeout_ms: wall * MINUTE, idle_timeout_ms: null };
}

const BUILD_BRIEF = `Read the surrounding modules, callers, types and tests before writing, so the change fits what is there. Change only the files your task allows. Follow any attached spec or UI mock-up faithfully, and reuse existing primitives and semantic design tokens instead of writing new ones. Verify with targeted checks, then prune duplicate or superfluous tests.`;
const DOCS_BRIEF = `Ground every statement in the real code, flags and paths, and read them rather than recalling them. Keep the project's terminology and heading style. Edit only the files your task allows.`;
const REVERT_BRIEF = `Revert cleanly: leave no dead exports, broken imports or orphaned tests behind. Verify with targeted checks that nothing still refers to what was removed.`;
const REVIEW_BRIEF = `Read the whole diff with its callers, types and the slice plan. Hunt real defects: logic errors, boundary cases, races, leaks, stale state, contract drift, missing error handling, broken compatibility and tests that only assert mocks. For each, cite the file and line, the concrete failure and the minimal fix, and mark it must-fix or small. Skip what linters and the type checker already cover.`;
const REPAIR_BRIEF = `Fix the exact root causes the failing check or reviewer findings report, without redoing what is sound. Keep every edit strictly in scope and verify with targeted checks.`;
const RESEARCH_BRIEF = `Scope the question by the decision that depends on it. Honour any stop rule, and list what you did not examine. Trace primary sources in code, configs and official docs, and separate confirmed facts from inferences with a file:line or URL and version for each. Lead with the direct answer, then the evidence, the trade-offs and a recommendation.`;
const ARCHITECTURE_BRIEF = `Never write implementation code or edit files. Inspect the real code, schemas and patterns first, and honour any stop rule on a diagnosis. Weigh the viable shapes on complexity, failure modes, migration cost and testability, then commit to one recommendation. Define the exact contracts, disjoint file ownership, state transitions, errors, invariants and verifiable acceptance checks, giving each spec as a fenced Markdown block.`;
const UI_DESIGN_BRIEF = `Never edit project source files. Read the spec, the design tokens and the component library so the new view feels native: extend existing primitives and use semantic tokens. Show realistic content and every applicable state (default, hover, focus, disabled, empty, loading, error). After saving and verifying the mock-up with visual_qa, give a concise spec of the primitives, tokens, responsive layout down to 390px and accessibility notes.`;

const build = (retries: number, wall: number, brief = BUILD_BRIEF): WorkflowStep => modelStep('build', 'agent', retries, wall, 10, brief);
const test = (wall: number): WorkflowStep => adapterStep('test', 'command', 'project-check', true, 0, wall);
const repair = (retries: number, wall: number): WorkflowStep => modelStep('repair', 'repair', retries, wall, 10, REPAIR_BRIEF);
const REVIEW = modelStep('review', 'review', 1, 30, 10, REVIEW_BRIEF);
const MERGE = adapterStep('merge', 'merge', 'merge-queue', true, 3, 10);

type Template = Omit<Workflow, 'id'>;

const delivery = (slug: string, title: string, onFailure: FailurePolicy, steps: WorkflowStep[]): Template =>
  ({ slug, title, kind: 'delivery', usesWorktree: true, onFailure, builtIn: true, steps });

const thinking = (slug: string, title: string, usesWorktree: boolean, steps: WorkflowStep[]): Template =>
  ({ slug, title, kind: 'thinking', usesWorktree, onFailure: 'pause_owner', builtIn: true, steps });

/**
 * The eight built-in workflows, seeded with no models: a step's models come from the owner, the v2 tiers or the
 * signed-in catalog, and a step with none pauses for the owner before dispatch. Optional steps ship disabled.
 */
export const DEFAULT_WORKFLOW_TEMPLATES: Readonly<Record<BuiltInWorkflowSlug, Template>> = {
  feature: delivery('feature', 'Feature', 'repair_then_replan', [
    build(2, 60), test(20), REVIEW, repair(2, 45), adapterStep('human_gate', 'gate', 'owner-gate', false, 0, 1440), MERGE,
  ]),
  bugfix: delivery('bugfix', 'Bug fix', 'repair_then_replan', [build(1, 60), test(20), REVIEW, repair(2, 45), MERGE]),
  docs: delivery('docs', 'Documentation', 'repair_only', [build(1, 30, DOCS_BRIEF), test(15), repair(1, 20), MERGE]),
  revert: delivery('revert', 'Revert', 'repair_only', [build(1, 30, REVERT_BRIEF), test(15), repair(1, 20), MERGE]),
  research: thinking('research', 'Research', false, [modelStep('investigate', 'agent', 1, 30, 10, RESEARCH_BRIEF, 'report')]),
  architecture: thinking('architecture', 'Architecture', false, [modelStep('design', 'agent', 1, 45, 10, ARCHITECTURE_BRIEF, 'report')]),
  ui_design: thinking('ui_design', 'UI Design', false, [modelStep('design', 'agent', 1, 45, 10, UI_DESIGN_BRIEF, 'design')]),
  release: {
    slug: 'release', title: 'Release', kind: 'release', usesWorktree: false, onFailure: 'pause_owner', builtIn: true,
    steps: [
      modelStep('release_notes', 'agent', 1, 15, 5),
      adapterStep('verify', 'command', 'project-check', true, 0, 20),
      adapterStep('release_gate', 'gate', 'release-gate', true, 0, 1440),
      adapterStep('publish', 'command', 'release-publish', true, 1, 30),
    ],
  },
};

const includes = (values: readonly string[], value: unknown): boolean => typeof value === 'string' && values.includes(value);
const isBlank = (value: string | null): boolean => value === null || value.trim() === '';
const isPositiveInteger = (n: number): boolean => Number.isInteger(n) && n > 0;

/** A slot's identity: effort `default` is the runner's own, the same as none. */
const slotKey = (slot: StepSlotConfig): string =>
  `${slot.runner}/${slot.model}/${slot.effort === 'default' ? '' : (slot.effort ?? '')}/${slot.speed ?? ''}`;

/** `slots` without a repeat of an earlier one, in order: the one rule for when two slots are the same. */
export function withoutRepeatedSlots(slots: readonly StepSlotConfig[]): StepSlotConfig[] {
  const seen = new Set<string>();
  return slots.filter((slot) => {
    const key = slotKey(slot);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * `slots` with every slot on `from` swapped for `to`, then without repeats: the one rule Replace model follows. A `to`
 * with no effort keeps each slot's own; an explicit `default` clears it.
 */
export function replaceSlotModel(slots: readonly StepSlotConfig[], from: Pick<StepSlotConfig, 'runner' | 'model'>, to: StepSlotConfig): StepSlotConfig[] {
  return withoutRepeatedSlots(slots.map((slot) => {
    if (slot.runner !== from.runner || slot.model !== from.model) return slot;
    const effort = to.effort === undefined ? slot.effort : to.effort === 'default' ? undefined : to.effort;
    return { runner: to.runner, model: to.model, ...(effort === undefined ? {} : { effort }), ...(to.speed === undefined ? {} : { speed: to.speed }) };
  }));
}

function slotProblems(models: readonly StepSlotConfig[]): string[] {
  const problems = models.flatMap((slot, index) => [
    ...(isValidRunnerId(slot.runner) ? [] : [`model ${index}: invalid runner ${slot.runner}`]),
    ...(slot.model.trim() === '' ? [`model ${index}: needs a model`] : []),
    ...(slot.effort === undefined || includes(EFFORTS, slot.effort) ? [] : [`model ${index}: unknown effort ${slot.effort}`]),
    ...(slot.speed === undefined || includes(SPEEDS, slot.speed) ? [] : [`model ${index}: unknown speed ${slot.speed}`]),
  ]);
  if (withoutRepeatedSlots(models).length !== models.length) problems.push('models must not repeat');
  return problems;
}

/** Why `output` is not one of the step's allowed outputs, most specific reason first. */
function outputProblem(output: StepOutputKind, { step_type }: WorkflowStep): string {
  if (step_type === 'review') return 'a review step\'s output is its verdict';
  if (output === 'verdict') return 'only a review step gives a verdict';
  if (step_type === 'repair') return 'a repair step only outputs code';
  return output === 'code' ? 'code output requires a worktree' : 'a release step only outputs a report or none';
}

/** A model step's brief and output: a brief is non-blank and bounded; an output is one its workflow and step type allow. */
function playbookProblems(step: WorkflowStep, { kind, usesWorktree }: WorkflowDefinition): string[] {
  const { brief, output } = step;
  const problems: string[] = [];
  if (brief !== undefined && brief.trim() === '') problems.push('brief must not be blank (omit it for none)');
  if (brief !== undefined && brief.length > STEP_BRIEF_MAX_CHARS) problems.push(`brief must be at most ${STEP_BRIEF_MAX_CHARS} characters`);
  if (output === undefined) return problems;
  if (!includes(STEP_OUTPUT_KINDS, output)) problems.push(`unknown output ${output}`);
  else if (!allowedStepOutputs(kind, step.step_type, usesWorktree).includes(output)) problems.push(outputProblem(output, step));
  return problems;
}

/** Model steps may list models and carry a playbook; adapter steps name an adapter and nothing else. */
function routeProblems(step: WorkflowStep, workflow: WorkflowDefinition): string[] {
  if (isModelStepType(step.step_type)) {
    return [...(step.adapter === null ? [] : ['must not name an adapter']), ...slotProblems(step.models), ...playbookProblems(step, workflow)];
  }
  return [
    ...(isBlank(step.adapter) ? ['needs an adapter'] : []),
    ...(step.models.length === 0 ? [] : ['must not list models']),
    ...(step.brief === undefined ? [] : ['must not have a brief']),
    ...(step.output === undefined ? [] : ['must not name an output']),
  ];
}

function limitProblems(step: WorkflowStep): string[] {
  const problems: string[] = [];
  if (!Number.isInteger(step.max_retries) || step.max_retries < 0) problems.push('max_retries must be a whole number of 0 or more');
  if (!isPositiveInteger(step.timeout_ms)) problems.push('timeout_ms must be a whole number above 0');
  if (step.idle_timeout_ms !== null && !isPositiveInteger(step.idle_timeout_ms)) problems.push('idle_timeout_ms must be null or a whole number above 0');
  if (step.token_or_cost_cap !== undefined && !(Number.isFinite(step.token_or_cost_cap) && step.token_or_cost_cap > 0)) {
    problems.push('token_or_cost_cap must be a finite number above 0');
  }
  return problems;
}

/** What is wrong with one step, as plain messages prefixed by its name; empty when it is valid. */
function stepProblems(step: WorkflowStep, workflow: WorkflowDefinition): string[] {
  const typeKnown = includes(STEP_TYPES, step.step_type);
  const problems = [
    ...(step.step_name.trim() === '' ? ['needs a step_name'] : []),
    ...(typeKnown ? routeProblems(step, workflow) : [`unknown step_type ${step.step_type}`]),
    ...limitProblems(step),
  ];
  return problems.map((problem) => `${step.step_name || 'step'}: ${problem}`);
}

const isAdapter = (step: WorkflowStep, adapter: string): boolean => step.adapter === adapter;

/** The slug, title, kind and policy are each one of what the contract allows. */
function fieldProblems(workflow: WorkflowDefinition): string[] {
  const problems: string[] = [];
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(workflow.slug)) problems.push(`slug ${JSON.stringify(workflow.slug)} must be lowercase letters, digits, _ or -`);
  if (workflow.title.trim() === '') problems.push('needs a title');
  if (!includes(WORKFLOW_KINDS, workflow.kind)) problems.push(`unknown kind ${workflow.kind}`);
  if (!includes(FAILURE_POLICIES, workflow.onFailure)) problems.push(`unknown onFailure ${workflow.onFailure}`);
  return problems;
}

/** Step counts and names, and what the `onFailure` policy needs, whatever the kind. */
function shapeProblems(workflow: WorkflowDefinition): string[] {
  const { steps } = workflow;
  const problems: string[] = [];
  if (!steps.some((step) => step.enabled)) problems.push('a workflow needs at least one enabled step');
  if (new Set(steps.map((step) => step.step_name)).size !== steps.length) problems.push('step names must be unique');
  if (steps.filter((step) => step.step_type === 'repair').length > 1) problems.push('a workflow has at most one repair step');
  const repairs = workflow.onFailure === 'repair_only' || workflow.onFailure === 'repair_then_replan';
  if (repairs && !steps.some((step) => step.enabled && step.step_type === 'repair')) problems.push(`onFailure ${workflow.onFailure} needs an enabled repair step`);
  return problems;
}

function deliveryProblems({ steps, usesWorktree }: WorkflowDefinition): string[] {
  const problems: string[] = [];
  if (!usesWorktree) problems.push('a delivery workflow builds in a worktree');
  const last = steps.at(-1);
  if (!workflowMerges({ steps })) problems.push('a delivery workflow needs an enabled merge step');
  else if (last?.step_type !== 'merge' || steps.filter((step) => step.step_type === 'merge').length > 1) problems.push('the merge step must be the last step');
  if (steps.some((step) => isAdapter(step, 'release-publish') || isAdapter(step, 'release-gate'))) problems.push('a delivery workflow must not publish or gate a release');
  return problems;
}

/** A thinking or release workflow never changes code, so it has no repair step and only ever pauses for the owner. */
function nonDeliveryProblems({ steps, onFailure }: WorkflowDefinition): string[] {
  return [
    ...(steps.some((step) => step.step_type === 'repair') ? ['only a delivery workflow may have a repair step'] : []),
    ...(onFailure === 'pause_owner' ? [] : ['only a delivery workflow may repair or replan']),
  ];
}

function thinkingProblems(workflow: WorkflowDefinition): string[] {
  const { steps } = workflow;
  return [
    ...(steps.some((step) => step.step_type === 'merge' || isAdapter(step, 'release-publish')) ? ['a thinking workflow never merges or publishes'] : []),
    ...(steps.some((step) => isAdapter(step, 'release-gate')) ? ['a thinking workflow cannot use a release gate'] : []),
    ...nonDeliveryProblems(workflow),
  ];
}

function releaseProblems(workflow: WorkflowDefinition): string[] {
  const { steps, usesWorktree } = workflow;
  const problems: string[] = nonDeliveryProblems(workflow);
  if (steps.some((step) => step.step_type === 'review')) problems.push('a release workflow cannot run a review step');
  if (steps.some((step) => isAdapter(step, 'owner-gate'))) problems.push('a release workflow uses a release gate, not a human gate');
  if (usesWorktree) problems.push('a release workflow runs on the main checkout, not a worktree');
  if (steps.some((step) => step.step_type === 'merge')) problems.push('a release workflow never merges');
  const publishes = steps.flatMap((step, index) => (step.enabled && step.step_type === 'command' && isAdapter(step, 'release-publish') ? [index] : []));
  const publishAt = publishes[0];
  if (publishes.length !== 1 || publishAt === undefined) return [...problems, 'a release workflow needs exactly one enabled release-publish command step'];
  const gateAt = steps.findIndex((step) => step.enabled && step.step_type === 'gate' && isAdapter(step, 'release-gate'));
  if (gateAt === -1 || gateAt > publishAt) problems.push('an enabled release-gate step must come before the publish step');
  return problems;
}

const KIND_PROBLEMS: Readonly<Record<WorkflowKind, (workflow: WorkflowDefinition) => string[]>> = {
  delivery: deliveryProblems,
  thinking: thinkingProblems,
  release: releaseProblems,
};

/** What is wrong with a workflow, as plain messages; empty when it is valid. */
export function workflowProblems(workflow: WorkflowDefinition): string[] {
  const byKind = Object.hasOwn(KIND_PROBLEMS, workflow.kind) ? KIND_PROBLEMS[workflow.kind](workflow) : [];
  return [...workflow.steps.flatMap((step) => stepProblems(step, workflow)), ...fieldProblems(workflow), ...shapeProblems(workflow), ...byKind];
}
