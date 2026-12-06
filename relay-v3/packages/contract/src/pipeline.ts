/** What a pipeline step does. Flat rows, no scripting: the engine's table runner gives each type its meaning. */
const STEP_TYPES = ['agent', 'command', 'review', 'gate', 'merge'] as const;

type StepType = (typeof STEP_TYPES)[number];

/** The autonomous model pools a step starts in before any escalation. */
const MODEL_TIERS = ['fast', 'standard', 'deep'] as const;

type ModelTier = (typeof MODEL_TIERS)[number];

/**
 * One flat pipeline step. `agent` and `review` steps name a `role` and a `base_tier`;
 * `command`, `gate` and `merge` steps name an `adapter` and have no tier.
 */
export interface PipelineStep {
  readonly step_name: string;
  readonly step_type: StepType;
  readonly role: string | null;
  readonly adapter: string | null;
  readonly base_tier: ModelTier | null;
  readonly max_retries: number;
  readonly timeout_ms: number;
  readonly token_or_cost_cap?: number;
}

export const SLICE_KINDS = ['feature', 'bugfix', 'docs', 'revert', 'spike'] as const;

export type SliceKind = (typeof SLICE_KINDS)[number];

export interface PipelinePreset {
  readonly kind: SliceKind;
  readonly steps: readonly PipelineStep[];
}

const MINUTE = 60_000;

function agentStep(step_name: string, role: string, base_tier: ModelTier, minutes: number, max_retries = 2): PipelineStep {
  return { step_name, step_type: 'agent', role, adapter: null, base_tier, max_retries, timeout_ms: minutes * MINUTE };
}

function reviewStep(base_tier: ModelTier): PipelineStep {
  return { step_name: 'review', step_type: 'review', role: 'reviewer', adapter: null, base_tier, max_retries: 1, timeout_ms: 30 * MINUTE };
}

function adapterStep(step_name: string, step_type: 'command' | 'gate' | 'merge', adapter: string, minutes: number): PipelineStep {
  return { step_name, step_type, role: null, adapter, base_tier: null, max_retries: step_type === 'merge' ? 3 : 0, timeout_ms: minutes * MINUTE };
}

const TEST = adapterStep('test', 'command', 'project-check', 20);
const MERGE = adapterStep('merge', 'merge', 'merge-queue', 10);

/**
 * The default pipeline for each slice kind (spec 4.1). `feature`'s optional gate is added per slice, not by default.
 * `bugfix` escalates sooner (one retry before the next tier). A `spike` has no merge step: it ends at `completed`.
 */
export const DEFAULT_PRESETS: Readonly<Record<SliceKind, PipelinePreset>> = {
  feature: { kind: 'feature', steps: [agentStep('build', 'coder', 'standard', 60), TEST, reviewStep('standard'), MERGE] },
  bugfix: { kind: 'bugfix', steps: [agentStep('build', 'coder', 'standard', 60, 1), TEST, reviewStep('standard'), MERGE] },
  docs: { kind: 'docs', steps: [agentStep('build', 'coder', 'fast', 30), TEST, MERGE] },
  revert: { kind: 'revert', steps: [agentStep('build', 'coder', 'fast', 30), TEST, MERGE] },
  spike: { kind: 'spike', steps: [agentStep('work', 'researcher', 'deep', 90), agentStep('report', 'researcher', 'standard', 30)] },
};

/** Whether a preset ends in a merge. Read from its steps, so the fact is stated once. */
export function presetMerges(preset: PipelinePreset): boolean {
  return preset.steps.some((step) => step.step_type === 'merge');
}

const isPositiveInteger = (n: number): boolean => Number.isInteger(n) && n > 0;

/** A required field must be a non-blank string; a field the step type does not use must be null. */
function fieldProblem(field: string, required: boolean, value: string | null): string[] {
  if (required) return value === null || value.trim() === '' ? [`needs ${field}`] : [];
  return value === null ? [] : [`must not name ${field}`];
}

function routeProblems(step: PipelineStep): string[] {
  const byRole = step.step_type === 'agent' || step.step_type === 'review';
  const problems = [
    ...fieldProblem('a role', byRole, step.role),
    ...fieldProblem('an adapter', !byRole, step.adapter),
    ...fieldProblem('a base_tier', byRole, step.base_tier),
  ];
  if (step.base_tier !== null && !(MODEL_TIERS as readonly string[]).includes(step.base_tier)) problems.push(`unknown base_tier ${step.base_tier}`);
  return problems;
}

function limitProblems(step: PipelineStep): string[] {
  const problems: string[] = [];
  if (!Number.isInteger(step.max_retries) || step.max_retries < 0) problems.push('max_retries must be a whole number of 0 or more');
  if (!isPositiveInteger(step.timeout_ms)) problems.push('timeout_ms must be a whole number above 0');
  if (step.token_or_cost_cap !== undefined && !(Number.isFinite(step.token_or_cost_cap) && step.token_or_cost_cap > 0)) problems.push('token_or_cost_cap must be a finite number above 0');
  return problems;
}

/** What is wrong with one step, as plain messages; empty when it is valid. */
function stepProblems(step: PipelineStep): string[] {
  const problems: string[] = [];
  if (step.step_name.trim() === '') problems.push('needs a step_name');
  if (!(STEP_TYPES as readonly string[]).includes(step.step_type)) problems.push(`unknown step_type ${step.step_type}`);
  return [...problems, ...routeProblems(step), ...limitProblems(step)].map((p) => `${step.step_name || 'step'}: ${p}`);
}

/** What is wrong with a preset: an unknown kind, invalid steps, repeated names, or a merge step anywhere but last. */
export function presetProblems(preset: PipelinePreset): string[] {
  const problems = preset.steps.flatMap(stepProblems);
  if (!(SLICE_KINDS as readonly string[]).includes(preset.kind)) problems.push(`unknown kind ${preset.kind}`);
  if (preset.steps.length === 0) problems.push('a preset needs at least one step');
  const names = preset.steps.map((step) => step.step_name);
  if (new Set(names).size !== names.length) problems.push('step names must be unique');
  const mergeAt = preset.steps.findIndex((step) => step.step_type === 'merge');
  if (mergeAt !== -1 && mergeAt !== preset.steps.length - 1) problems.push('the merge step must be the last step');
  return problems;
}
