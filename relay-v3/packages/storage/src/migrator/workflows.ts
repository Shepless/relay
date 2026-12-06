// v2's three model tiers (`modelTiers.fast|standard|deep` and their efforts) translated into the models of v3's ten
// built-in workflows, per Section 3.1–3.2 of the unified-workflows spec. Deterministic: same settings, same slots.
import { DEFAULT_WORKFLOW_TEMPLATES, EFFORTS, withoutRepeatedSlots, type StepSlotConfig, type WorkflowDefinition } from '@relay-v3/contract';
import type { MigrationReport } from './report';

type Tier = 'fast' | 'standard' | 'deep';
type BuiltInSlug = keyof typeof DEFAULT_WORKFLOW_TEMPLATES;

/** v2's flat `settings.json`: dotted keys to strings, numbers or objects. */
export type V2Settings = Readonly<Record<string, unknown>>;

/** Each built-in workflow's model steps and the v2 tiers their slots come from, in fallback order. */
const STEP_TIERS: Readonly<Record<BuiltInSlug, Readonly<Record<string, readonly Tier[]>>>> = {
  feature: { build: ['standard'], review: ['standard'], repair: ['standard', 'deep'], knowledge: ['fast', 'standard'] },
  bugfix: { build: ['standard'], review: ['standard'], repair: ['deep', 'standard'], knowledge: ['fast', 'standard'] },
  docs: { build: ['fast', 'standard'], repair: ['standard'] },
  revert: { build: ['fast', 'standard'], repair: ['standard'] },
  research: { investigate: ['standard', 'fast'] },
  architecture: { design: ['deep', 'standard'] },
  ui_design: { design: ['standard', 'deep'] },
  security_audit: { audit: ['deep', 'standard'] },
  spike: { work: ['deep', 'standard'], report: ['standard', 'fast'] },
  release: { release_notes: ['fast', 'standard'] },
};

/** v2 tool names (lower-cased) and the v3 runner each is. */
const RUNNER_OF_TOOL: Readonly<Record<string, StepSlotConfig['runner']>> = {
  'claude code': 'claude',
  claude: 'claude',
  antigravity: 'agy',
  agy: 'agy',
  codex: 'codex',
};

/** The v3 runner a v2 tool or session runner name is; undefined when v3 has no such runner. */
export const runnerOf = (tool: string): StepSlotConfig['runner'] | undefined => RUNNER_OF_TOOL[tool.trim().toLowerCase()];

/** {@link runnerOf} in SQL, for the v2 runner name in `column`; a name v3 has no runner for is left as it was. */
export function runnerSql(column: string): string {
  const cases = Object.entries(RUNNER_OF_TOOL).map(([tool, runner]) => `WHEN '${tool}' THEN '${runner}'`).join(' ');
  return `CASE lower(trim(${column})) ${cases} ELSE ${column} END`;
}

function tierEffort(settings: V2Settings, tier: Tier): StepSlotConfig['effort'] {
  const effort = settings[`modelTiers.${tier}Effort`];
  return (EFFORTS as readonly unknown[]).includes(effort) ? (effort as StepSlotConfig['effort']) : undefined;
}

/** One v2 `"Tool/model"` entry as a slot; undefined (and logged) when its tool is unknown or its model blank. */
function slotOf(entry: string, effort: StepSlotConfig['effort'], report: MigrationReport): StepSlotConfig | undefined {
  const slash = entry.indexOf('/');
  const runner = slash > 0 ? runnerOf(entry.slice(0, slash)) : undefined;
  const model = slash > 0 ? entry.slice(slash + 1).trim() : '';
  if (runner === undefined || model === '') {
    report.anomalies.push(`model tier entry "${entry}" skipped: unknown tool or no model`);
    return undefined;
  }
  return effort === undefined ? { runner, model } : { runner, model, effort };
}

/** The ordered slots of each v2 tier; an unset or empty tier has none. */
export function readTiers(settings: V2Settings, report: MigrationReport): Record<Tier, StepSlotConfig[]> {
  const tier = (name: Tier): StepSlotConfig[] => {
    const value = settings[`modelTiers.${name}`];
    if (typeof value !== 'string') return [];
    const entries = value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    return withoutRepeatedSlots(entries.flatMap((entry) => slotOf(entry, tierEffort(settings, name), report) ?? []));
  };
  return { fast: tier('fast'), standard: tier('standard'), deep: tier('deep') };
}

/** All ten built-in workflows, each model step listing its tiers' slots merged in order without repeats. */
export function builtInWorkflows(tiers: Readonly<Record<Tier, readonly StepSlotConfig[]>>): WorkflowDefinition[] {
  return (Object.keys(STEP_TIERS) as BuiltInSlug[]).map((slug) => {
    const template = DEFAULT_WORKFLOW_TEMPLATES[slug];
    const stepTiers = STEP_TIERS[slug];
    return {
      slug: template.slug,
      title: template.title,
      kind: template.kind,
      usesWorktree: template.usesWorktree,
      onFailure: template.onFailure,
      steps: template.steps.map((step) => {
        const from = stepTiers[step.step_name];
        return from === undefined ? step : { ...step, models: withoutRepeatedSlots(from.flatMap((tier) => tiers[tier])) };
      }),
    };
  });
}
