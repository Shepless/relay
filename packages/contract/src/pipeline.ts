import { normalizeCheckName } from './checks';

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

export const PLAYBOOK_FAILURE_CAUSES = ['auth', 'routing'] as const;
export type PlaybookFailureCause = (typeof PLAYBOOK_FAILURE_CAUSES)[number];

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
 * a check that failed, did not run or timed out; a merge that conflicted; a merge or repair that
 * found nothing to build; a repair that strayed out of scope; and a runner that ended with no verdict or errored. The last two are runner aborts:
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
/** The most slices one `slice` `save_batch` plans at once. */
export const SLICE_BATCH_MAX = 25;

export const BUILT_IN_WORKFLOW_SLUGS = [
  'feature', 'bugfix', 'docs', 'revert', 'quick',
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
  readonly timeout_ms: number | null;
  readonly idle_timeout_ms: number | null;
  /** A merge step only: run the project's checks before merging. Absent: true. */
  readonly checkBeforeMerge?: boolean;
  /** A Checks or merge step only: run just the project checks with these names. Absent: all of them. */
  readonly checkNames?: readonly string[];
  readonly token_or_cost_cap?: number;
  /** A model step's playbook: extra instructions its task carries. Absent: none. */
  readonly brief?: string;
  /** What a model step leaves behind. Absent: what its step type and worktree imply. */
  readonly output?: StepOutputKind;
  /** A review step only: how many of its top slots review at once, in owner order. Absent: 1. */
  readonly parallelModels?: 1 | 2 | 3;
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
export const DEFAULT_STEP_IDLE_TIMEOUT_MS = 20 * MINUTE;

function modelStep(
  step_name: string, step_type: 'agent' | 'review' | 'repair', max_retries: number, brief?: string, output?: StepOutputKind,
): WorkflowStep {
  const step: WorkflowStep = { step_name, step_type, adapter: null, enabled: true, models: [], max_retries, timeout_ms: null, idle_timeout_ms: DEFAULT_STEP_IDLE_TIMEOUT_MS };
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
const QUICK_BRIEF = `Make the one small change asked for. Read the code around it first, keep the edit narrow and verify with targeted checks.`;
const REVIEW_BRIEF = `Read the whole diff with its callers, types and the slice plan. Hunt real defects: logic errors, boundary cases, races, leaks, stale state, contract drift, missing error handling, broken compatibility and tests that only assert mocks. Also check clear Engineering Standards violations introduced in the diff: duplicated helpers or components, leaked I/O or wall clocks in pure code, silent caps or truncation, invented jargon in user-facing copy, and brittle style or mock test assertions. For each, cite the file and line, the concrete failure and the minimal fix, and mark it "must" (blocks approval: a genuine bug, an unmet acceptance check, a realistic failure mode, or a clear Engineering Standards violation introduced in the diff) or "small" (optional polish, and always rare or speculative edge cases and defensive hardening, never "must"). Raise every real finding in the first round, not trickled out over later ones. Give approve when every acceptance check is met and no finding is "must", with any "small" notes; changes_needed for any "must" defect or unmet check; needs_decision only for a product question. Skip what linters and the type checker already cover.`;
const REPAIR_BRIEF = `Fix the exact root causes the failing check or reviewer findings report, without redoing what is sound. Keep every edit strictly in scope and verify with targeted checks.`;
const RESEARCH_BRIEF = `Scope the question by the decision that depends on it. Honour any stop rule, and list what you did not examine. Trace primary sources in code, configs and official docs, and separate confirmed facts from inferences with a file:line or URL and version for each. Lead with the direct answer, then the evidence, the trade-offs and a recommendation.`;
const ARCHITECTURE_BRIEF = `Never write implementation code or edit files. Inspect the real code, schemas and patterns first, and honour any stop rule on a diagnosis. Weigh the viable shapes on complexity, failure modes, migration cost and testability, then commit to one recommendation. Define the exact contracts, disjoint file ownership, state transitions, errors, invariants and verifiable acceptance checks, giving each spec as a fenced Markdown block.`;
const UI_DESIGN_BRIEF = `Never edit project source files. Read the spec, the design tokens and the component library so the new view feels native: extend existing primitives and use semantic tokens. Show realistic content and every applicable state (default, hover, focus, disabled, empty, loading, error). After saving and verifying the mock-up with visual_qa, give a concise spec of the primitives, tokens, responsive layout down to 390px and accessibility notes.`;

const build = (retries: number, brief = BUILD_BRIEF): WorkflowStep => modelStep('build', 'agent', retries, brief);
const repair = (retries: number): WorkflowStep => modelStep('repair', 'repair', retries, REPAIR_BRIEF);
const REVIEW = modelStep('review', 'review', 1, REVIEW_BRIEF);
const MERGE = adapterStep('merge', 'merge', 'merge-queue', true, 3, 20);

type Template = Omit<Workflow, 'id'>;

const delivery = (slug: string, title: string, onFailure: FailurePolicy, steps: WorkflowStep[]): Template =>
  ({ slug, title, kind: 'delivery', usesWorktree: true, onFailure, builtIn: true, steps });

const thinking = (slug: string, title: string, usesWorktree: boolean, steps: WorkflowStep[]): Template =>
  ({ slug, title, kind: 'thinking', usesWorktree, onFailure: 'pause_owner', builtIn: true, steps });

/**
 * The nine built-in workflows, seeded with no models: a step's models come from the owner, the v2 tiers or the
 * signed-in catalog, and a step with none pauses for the owner before dispatch. Optional steps ship disabled: that
 * includes nothing for checks: a delivery workflow checks inside its merge step.
 */
export const DEFAULT_WORKFLOW_TEMPLATES: Readonly<Record<BuiltInWorkflowSlug, Template>> = {
  feature: delivery('feature', 'Feature', 'repair_then_replan', [
    build(2), REVIEW, repair(2), adapterStep('human_gate', 'gate', 'owner-gate', false, 0, 1440), MERGE,
  ]),
  bugfix: delivery('bugfix', 'Bug fix', 'repair_then_replan', [build(1), REVIEW, repair(2), MERGE]),
  docs: delivery('docs', 'Documentation', 'repair_only', [build(1, DOCS_BRIEF), repair(1), MERGE]),
  revert: delivery('revert', 'Revert', 'repair_only', [build(1, REVERT_BRIEF), repair(1), MERGE]),
  quick: delivery('quick', 'Quick task', 'repair_only', [build(1, QUICK_BRIEF), repair(1), MERGE]),
  research: thinking('research', 'Research', false, [modelStep('investigate', 'agent', 1, RESEARCH_BRIEF, 'report')]),
  architecture: thinking('architecture', 'Architecture', false, [modelStep('design', 'agent', 1, ARCHITECTURE_BRIEF, 'report')]),
  ui_design: thinking('ui_design', 'UI Design', false, [modelStep('design', 'agent', 1, UI_DESIGN_BRIEF, 'design')]),
  release: {
    slug: 'release', title: 'Release', kind: 'release', usesWorktree: false, onFailure: 'pause_owner', builtIn: true,
    steps: [
      modelStep('release_notes', 'agent', 1),
      adapterStep('verify', 'command', 'project-check', true, 0, 20),
      adapterStep('release_gate', 'gate', 'release-gate', true, 0, 1440),
      adapterStep('publish', 'command', 'release-publish', true, 1, 30),
    ],
  },
};

const includes = (values: readonly string[], value: unknown): boolean => typeof value === 'string' && values.includes(value);
const isBlank = (value: string | null): boolean => value === null || value.trim() === '';
const validTimeout = (ms: number | null): boolean => ms === null || (Number.isInteger(ms) && ms > 0);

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

/** The names the engine gives its own recovery steps; a workflow step must never use one. */
export const RECOVERY_STEPS = { resolveConflict: 'resolve_conflict', checkRepair: 'check_repair', postRebaseRepair: 'post_rebase_repair', replan: 'replan' } as const;
/** Names only older history holds: `rebase_repair` covered every merge-time repair before check failures and post-rebase failures were told apart. */
export const RETIRED_RECOVERY_STEP_NAMES = ['rebase_repair'] as const;
/** The recovery steps that fix a failed check at the merge step, including the retired name older records carry. */
export const MERGE_REPAIR_STEP_NAMES = ['check_repair', 'post_rebase_repair', 'rebase_repair'] as const;
export const RESERVED_STEP_NAMES = [...Object.values(RECOVERY_STEPS), ...RETIRED_RECOVERY_STEP_NAMES] as const;

/** Where a slice at the merge step is right now, so every screen shows the same live progress. */
export const MERGE_PHASES = ['queued', 'checking', 'batch_checking', 'rebasing', 'rechecking', 'landing', 'pushing', 'opening_pr'] as const;
export type MergePhase = (typeof MERGE_PHASES)[number];
/** `count` is the slices ahead (queued) or in the batch (batch_checking). */
export interface MergeActivity { readonly phase: MergePhase; readonly count?: number }

type StepProblemCode =
  | 'step_name_missing' | 'step_name_reserved' | 'step_type_unknown'
  | 'adapter_forbidden' | 'adapter_missing' | 'models_forbidden' | 'brief_forbidden' | 'output_forbidden' | 'check_forbidden'
  | 'check_names_forbidden' | 'check_names_invalid'
  | 'models_repeat' | 'brief_blank' | 'output_unknown' | 'output_review_verdict' | 'output_verdict_only_review'
  | 'output_repair_code' | 'parallel_models_invalid' | 'output_code_worktree' | 'output_release_report'
  | 'max_retries_invalid' | 'timeout_invalid' | 'idle_timeout_invalid' | 'cap_invalid';

type WholeProblemCode =
  | 'no_enabled_step' | 'duplicate_step_names' | 'multiple_repair_steps'
  | 'delivery_needs_worktree' | 'delivery_needs_merge' | 'merge_not_last' | 'delivery_release_step' | 'delivery_command_step'
  | 'non_delivery_repair_step' | 'non_delivery_repair_policy'
  | 'thinking_merges_or_publishes' | 'thinking_release_gate'
  | 'release_review_step' | 'release_human_gate' | 'release_worktree' | 'release_merges' | 'release_notes_step' | 'release_publish_count' | 'release_gate_order'
  | 'slug_invalid' | 'title_missing' | 'kind_unknown' | 'on_failure_unknown';

/**
 * One thing wrong with a workflow. `message` is the plain sentence (step problems are prefixed `name: `); callers that
 * act on a problem switch on `code` and read the typed fields rather than parsing `message`.
 */
export type WorkflowProblem =
  | { readonly code: WholeProblemCode; readonly message: string }
  | { readonly code: 'repair_required'; readonly policy: FailurePolicy; readonly message: string }
  | { readonly code: StepProblemCode; readonly step: string; readonly message: string }
  | { readonly code: 'brief_too_long'; readonly step: string; readonly max: number; readonly message: string }
  | { readonly code: 'model_needed'; readonly step: string; readonly index: number; readonly message: string }
  | { readonly code: 'model_invalid'; readonly step: string; readonly index: number; readonly detail: string; readonly message: string };

const problem = (code: WholeProblemCode, message: string): WorkflowProblem => ({ code, message });
const stepProblem = (step: WorkflowStep, code: StepProblemCode, text: string): WorkflowProblem => ({ code, step: step.step_name, message: `${step.step_name || 'step'}: ${text}` });

function slotProblems(step: WorkflowStep): WorkflowProblem[] {
  const invalid = (index: number, detail: string): WorkflowProblem =>
    ({ code: 'model_invalid', step: step.step_name, index, detail, message: `${step.step_name || 'step'}: model ${index}: ${detail}` });
  const problems = step.models.flatMap((slot, index) => [
    ...(isValidRunnerId(slot.runner) ? [] : [invalid(index, `invalid runner ${slot.runner}`)]),
    ...(slot.model.trim() === '' ? [{ code: 'model_needed', step: step.step_name, index, message: `${step.step_name || 'step'}: model ${index}: needs a model` } satisfies WorkflowProblem] : []),
    ...(slot.effort === undefined || includes(EFFORTS, slot.effort) ? [] : [invalid(index, `unknown effort ${slot.effort}`)]),
    ...(slot.speed === undefined || includes(SPEEDS, slot.speed) ? [] : [invalid(index, `unknown speed ${slot.speed}`)]),
  ]);
  if (withoutRepeatedSlots(step.models).length !== step.models.length) problems.push(stepProblem(step, 'models_repeat', 'models must not repeat'));
  return problems;
}

/** Why `output` is not one of the step's allowed outputs, most specific reason first. */
function outputProblem(output: StepOutputKind, step: WorkflowStep): WorkflowProblem {
  if (step.step_type === 'review') return stepProblem(step, 'output_review_verdict', 'a review step\'s output is its verdict');
  if (output === 'verdict') return stepProblem(step, 'output_verdict_only_review', 'only a review step gives a verdict');
  if (step.step_type === 'repair') return stepProblem(step, 'output_repair_code', 'a repair step only outputs code');
  return output === 'code'
    ? stepProblem(step, 'output_code_worktree', 'code output requires a worktree')
    : stepProblem(step, 'output_release_report', 'a release step only outputs a report or none');
}

/** Outputs a thinking step may leave and still run several models at once: none writes files or markup. */
const FAN_OUT_OUTPUTS: readonly StepOutputKind[] = ['report', 'slices', 'none'];

/** Whether `step` may run 2 or 3 models side by side: a code review, or a read-only thinking step (never build, repair, merge, command, gate, HTML design or code). */
export function fansOut(step: WorkflowStep, { kind }: Pick<WorkflowDefinition, 'kind'>): boolean {
  if (kind === 'release' || step.adapter !== null) return false;
  if (step.step_type === 'review') return true;
  return kind === 'thinking' && step.step_type === 'agent' && FAN_OUT_OUTPUTS.includes(stepOutputOf(step));
}

/** Parallel models: 1, 2 or 3; above 1 only where `fansOut` allows. */
function parallelProblems(step: WorkflowStep, workflow: WorkflowDefinition): WorkflowProblem[] {
  const { parallelModels } = step;
  const valid = parallelModels === undefined || ((parallelModels === 1 || ((parallelModels === 2 || parallelModels === 3) && fansOut(step, workflow))));
  return valid ? [] : [stepProblem(step, 'parallel_models_invalid', 'parallelModels is 1, 2 or 3, and above 1 only on a review step or a thinking step that outputs a report, slices or nothing')];
}

/** A model step's brief and output: a brief is non-blank and bounded; an output is one its workflow and step type allow. */
function playbookProblems(step: WorkflowStep, { kind, usesWorktree }: WorkflowDefinition): WorkflowProblem[] {
  const { brief, output } = step;
  const problems: WorkflowProblem[] = [];
  if (brief !== undefined && brief.trim() === '') problems.push(stepProblem(step, 'brief_blank', 'brief must not be blank (omit it for none)'));
  if (brief !== undefined && brief.length > STEP_BRIEF_MAX_CHARS) {
    problems.push({ code: 'brief_too_long', step: step.step_name, max: STEP_BRIEF_MAX_CHARS, message: `${step.step_name || 'step'}: brief must be at most ${STEP_BRIEF_MAX_CHARS} characters` });
  }
  if (output === undefined) return problems;
  if (!includes(STEP_OUTPUT_KINDS, output)) problems.push(stepProblem(step, 'output_unknown', `unknown output ${output}`));
  else if (!allowedStepOutputs(kind, step.step_type, usesWorktree).includes(output)) problems.push(outputProblem(output, step));
  return problems;
}

/** Model steps may list models and carry a playbook; adapter steps name an adapter and nothing else. */
function routeProblems(step: WorkflowStep, workflow: WorkflowDefinition): WorkflowProblem[] {
  if (isModelStepType(step.step_type)) {
    return [...(step.adapter === null ? [] : [stepProblem(step, 'adapter_forbidden', 'must not name an adapter')]), ...slotProblems(step), ...playbookProblems(step, workflow), ...parallelProblems(step, workflow)];
  }
  return [
    ...(isBlank(step.adapter) ? [stepProblem(step, 'adapter_missing', 'needs an adapter')] : []),
    ...(step.models.length === 0 ? [] : [stepProblem(step, 'models_forbidden', 'must not list models')]),
    ...(step.brief === undefined ? [] : [stepProblem(step, 'brief_forbidden', 'must not have a brief')]),
    ...(step.output === undefined ? [] : [stepProblem(step, 'output_forbidden', 'must not name an output')]),
    ...parallelProblems(step, workflow),
  ];
}

/** Picked check names: only where checks run, and a non-empty list of valid, different names. */
function checkNameProblems(step: WorkflowStep): WorkflowProblem[] {
  const { checkNames } = step;
  if (checkNames === undefined) return [];
  if (step.step_type !== 'merge' && !(step.step_type === 'command' && isAdapter(step, 'project-check'))) {
    return [stepProblem(step, 'check_names_forbidden', 'only a Checks or merge step can pick checks by name')];
  }
  const names = checkNames.map((raw) => {
    const label = normalizeCheckName(raw);
    return label.ok ? label.name : null;
  });
  const valid = names.length > 0 && !names.includes(null) && new Set(names).size === names.length;
  return valid ? [] : [stepProblem(step, 'check_names_invalid', 'checkNames must list different, valid check names (omit it to run all checks)')];
}

function limitProblems(step: WorkflowStep): WorkflowProblem[] {
  const problems: WorkflowProblem[] = [];
  if (!Number.isInteger(step.max_retries) || step.max_retries < 0) problems.push(stepProblem(step, 'max_retries_invalid', 'max_retries must be a whole number of 0 or more'));
  if (!validTimeout(step.timeout_ms)) problems.push(stepProblem(step, 'timeout_invalid', 'timeout_ms must be null or a whole number above 0'));
  if (!validTimeout(step.idle_timeout_ms)) problems.push(stepProblem(step, 'idle_timeout_invalid', 'idle_timeout_ms must be null or a whole number above 0'));
  if (step.checkBeforeMerge !== undefined && step.step_type !== 'merge') problems.push(stepProblem(step, 'check_forbidden', 'only a merge step can check before merging'));
  problems.push(...checkNameProblems(step));
  if (step.token_or_cost_cap !== undefined && !(Number.isFinite(step.token_or_cost_cap) && step.token_or_cost_cap > 0)) {
    problems.push(stepProblem(step, 'cap_invalid', 'token_or_cost_cap must be a finite number above 0'));
  }
  return problems;
}

/** What is wrong with one step; empty when it is valid. */
function stepProblems(step: WorkflowStep, workflow: WorkflowDefinition): WorkflowProblem[] {
  return [
    ...(step.step_name.trim() === '' ? [stepProblem(step, 'step_name_missing', 'needs a step_name')] : []),
    ...(includes(RESERVED_STEP_NAMES, step.step_name) ? [stepProblem(step, 'step_name_reserved', 'step name is reserved for Relay\'s own recovery steps')] : []),
    ...(includes(STEP_TYPES, step.step_type) ? routeProblems(step, workflow) : [stepProblem(step, 'step_type_unknown', `unknown step_type ${step.step_type}`)]),
    ...limitProblems(step),
  ];
}

const isAdapter = (step: WorkflowStep, adapter: string): boolean => step.adapter === adapter;

/** The slug, title, kind and policy are each one of what the contract allows. */
function fieldProblems(workflow: WorkflowDefinition): WorkflowProblem[] {
  const problems: WorkflowProblem[] = [];
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(workflow.slug)) problems.push(problem('slug_invalid', `slug ${JSON.stringify(workflow.slug)} must be lowercase letters, digits, _ or -`));
  if (workflow.title.trim() === '') problems.push(problem('title_missing', 'needs a title'));
  if (!includes(WORKFLOW_KINDS, workflow.kind)) problems.push(problem('kind_unknown', `unknown kind ${workflow.kind}`));
  if (!includes(FAILURE_POLICIES, workflow.onFailure)) problems.push(problem('on_failure_unknown', `unknown onFailure ${workflow.onFailure}`));
  return problems;
}

/** Step counts and names, and what the `onFailure` policy needs, whatever the kind. */
function shapeProblems(workflow: WorkflowDefinition): WorkflowProblem[] {
  const { steps } = workflow;
  const problems: WorkflowProblem[] = [];
  if (!steps.some((step) => step.enabled)) problems.push(problem('no_enabled_step', 'a workflow needs at least one enabled step'));
  if (new Set(steps.map((step) => step.step_name)).size !== steps.length) problems.push(problem('duplicate_step_names', 'step names must be unique'));
  if (steps.filter((step) => step.step_type === 'repair').length > 1) problems.push(problem('multiple_repair_steps', 'a workflow has at most one repair step'));
  const repairs = workflow.onFailure === 'repair_only' || workflow.onFailure === 'repair_then_replan';
  if (repairs && !steps.some((step) => step.enabled && step.step_type === 'repair')) {
    problems.push({ code: 'repair_required', policy: workflow.onFailure, message: `onFailure ${workflow.onFailure} needs an enabled repair step` });
  }
  return problems;
}

function deliveryProblems({ steps, usesWorktree }: WorkflowDefinition): WorkflowProblem[] {
  const problems: WorkflowProblem[] = [];
  if (!usesWorktree) problems.push(problem('delivery_needs_worktree', 'a delivery workflow builds in a worktree'));
  const last = steps.at(-1);
  if (!workflowMerges({ steps })) problems.push(problem('delivery_needs_merge', 'a delivery workflow needs an enabled merge step'));
  else if (last?.step_type !== 'merge' || steps.filter((step) => step.step_type === 'merge').length > 1) problems.push(problem('merge_not_last', 'the merge step must be the last step'));
  if (steps.some((step) => isAdapter(step, 'release-publish') || isAdapter(step, 'release-gate'))) problems.push(problem('delivery_release_step', 'a delivery workflow must not publish or gate a release'));
  if (steps.some((step) => step.step_type === 'command' && !isAdapter(step, 'project-check'))) {
    problems.push(problem('delivery_command_step', 'a delivery workflow command step can only run project checks'));
  }
  return problems;
}

/** A thinking or release workflow never changes code, so it has no repair step and only ever pauses for the owner. */
function nonDeliveryProblems({ steps, onFailure }: WorkflowDefinition): WorkflowProblem[] {
  return [
    ...(steps.some((step) => step.step_type === 'repair') ? [problem('non_delivery_repair_step', 'only a delivery workflow may have a repair step')] : []),
    ...(onFailure === 'pause_owner' ? [] : [problem('non_delivery_repair_policy', 'only a delivery workflow may repair or replan')]),
  ];
}

function thinkingProblems(workflow: WorkflowDefinition): WorkflowProblem[] {
  const { steps } = workflow;
  return [
    ...(steps.some((step) => step.step_type === 'merge' || isAdapter(step, 'release-publish')) ? [problem('thinking_merges_or_publishes', 'a thinking workflow never merges or publishes')] : []),
    ...(steps.some((step) => isAdapter(step, 'release-gate')) ? [problem('thinking_release_gate', 'a thinking workflow cannot use a release gate')] : []),
    ...nonDeliveryProblems(workflow),
  ];
}

/** A release writes its notes, has the owner approve them at the gate, then publishes exactly once, in that order. */
function releaseOrderProblems(steps: readonly WorkflowStep[]): WorkflowProblem[] {
  const problems: WorkflowProblem[] = [];
  const publishes = steps.flatMap((step, index) => (step.enabled && step.step_type === 'command' && isAdapter(step, 'release-publish') ? [index] : []));
  const publishAt = publishes[0];
  // An agent step is what writes the notes and names the version, which the publish cannot do without.
  const agents = steps.flatMap((step, index) => (step.enabled && step.step_type === 'agent' ? [index] : []));
  const gateAt = steps.findIndex((step) => step.enabled && step.step_type === 'gate' && isAdapter(step, 'release-gate'));
  // The owner approves the notes and version at the gate, so no agent step may run (and rewrite them) after it or the publish.
  const approvedAt = Math.min(publishAt ?? steps.length, gateAt === -1 ? steps.length : gateAt);
  if (agents.length === 0 || agents.some((index) => index > approvedAt)) {
    problems.push(problem('release_notes_step', 'a release workflow needs an enabled release_notes agent step before the release-gate and publish steps, and no agent step after them'));
  }
  if (publishes.length !== 1 || publishAt === undefined) return [...problems, problem('release_publish_count', 'a release workflow needs exactly one enabled release-publish command step')];
  if (gateAt === -1 || gateAt > publishAt) problems.push(problem('release_gate_order', 'an enabled release-gate step must come before the publish step'));
  return problems;
}

function releaseProblems(workflow: WorkflowDefinition): WorkflowProblem[] {
  const { steps, usesWorktree } = workflow;
  const problems = nonDeliveryProblems(workflow);
  if (steps.some((step) => step.step_type === 'review')) problems.push(problem('release_review_step', 'a release workflow cannot run a review step'));
  if (steps.some((step) => isAdapter(step, 'owner-gate'))) problems.push(problem('release_human_gate', 'a release workflow uses a release gate, not a human gate'));
  if (usesWorktree) problems.push(problem('release_worktree', 'a release workflow runs on the main checkout, not a worktree'));
  if (steps.some((step) => step.step_type === 'merge')) problems.push(problem('release_merges', 'a release workflow never merges'));
  return [...problems, ...releaseOrderProblems(steps)];
}

const KIND_PROBLEMS: Readonly<Record<WorkflowKind, (workflow: WorkflowDefinition) => WorkflowProblem[]>> = {
  delivery: deliveryProblems,
  thinking: thinkingProblems,
  release: releaseProblems,
};

/** What is wrong with a workflow, typed so a caller dispatches on `code`; empty when it is valid. */
export function workflowProblemDetails(workflow: WorkflowDefinition): WorkflowProblem[] {
  const byKind = Object.hasOwn(KIND_PROBLEMS, workflow.kind) ? KIND_PROBLEMS[workflow.kind](workflow) : [];
  return [...workflow.steps.flatMap((step) => stepProblems(step, workflow)), ...fieldProblems(workflow), ...shapeProblems(workflow), ...byKind];
}

/** What is wrong with a workflow, as plain messages; empty when it is valid. */
export function workflowProblems(workflow: WorkflowDefinition): string[] {
  return workflowProblemDetails(workflow).map((found) => found.message);
}

/** What places a dispatch in a step's parallel rounds: `roundKey` ties the lanes that ran side by side, `laneIndex` is its 0-based slot. */
interface RoundDispatch {
  readonly runId: string;
  readonly stepName: string;
  readonly dispatchId: string;
  readonly roundKey?: string | null;
  readonly laneIndex?: number | null;
}

/** A dispatch's 1-based round of its step, and, only where that round ran side by side, its 1-based lane and the round's lane count. */
export interface ParallelDispatchMeta {
  readonly round: number;
  readonly lane?: number;
  readonly laneCount?: number;
}

/**
 * The one place rounds and lanes are numbered; never guess them from attempt counters. Takes every dispatch of each run's
 * step, oldest first (a later window would number its rounds from 1), and answers them in the same order. An untagged
 * dispatch is a round of its own, so its round is its attempt; a crashed lane's fallback shares its round and lane.
 */
export function annotateParallelDispatches<T extends RoundDispatch>(dispatches: readonly T[]): (T & ParallelDispatchMeta)[] {
  const steps = new Map<string, Map<string, { readonly round: number; readonly lanes: Set<number> }>>();
  const placed = dispatches.map((dispatch) => {
    const step = JSON.stringify([dispatch.runId, dispatch.stepName]);
    const rounds = steps.get(step) ?? new Map<string, { readonly round: number; readonly lanes: Set<number> }>();
    steps.set(step, rounds);
    const key = dispatch.roundKey ?? dispatch.dispatchId;
    const round = rounds.get(key) ?? { round: rounds.size + 1, lanes: new Set<number>() };
    rounds.set(key, round);
    if (dispatch.roundKey != null && dispatch.laneIndex != null) round.lanes.add(dispatch.laneIndex);
    return { dispatch, round };
  });
  return placed.map(({ dispatch, round: { round, lanes } }) => ({
    ...dispatch,
    round,
    ...(lanes.size > 1 && dispatch.laneIndex != null ? { lane: dispatch.laneIndex + 1, laneCount: lanes.size } : {}),
  }));
}
