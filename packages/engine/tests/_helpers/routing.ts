// Test-only: never imported by a program.
import { DEFAULT_VERSION, DEFAULT_WORKFLOW_TEMPLATES, EMPTY_CAPABILITIES, type RunnerKind, type StepSlotConfig, type Subscription, type WorkflowStep } from '@relay-v3/contract';
import type { Availability } from '../../src/index';

export const OPUS: StepSlotConfig = { runner: 'claude', model: 'opus', effort: 'high' };
export const SONNET: StepSlotConfig = { runner: 'claude', model: 'sonnet' };
export const GPT: StepSlotConfig = { runner: 'codex', model: 'gpt-5', effort: 'high' };
export const GEMINI: StepSlotConfig = { runner: 'agy', model: 'gemini-3-pro' };
/** Claude's model run through Antigravity: an Anthropic model on a Google runner. */
export const AGY_SONNET: StepSlotConfig = { runner: 'agy', model: 'claude-sonnet' };

/** Feature's step `name` with `models`. */
export function step(name: string, models: readonly StepSlotConfig[]): WorkflowStep {
  const found = DEFAULT_WORKFLOW_TEMPLATES.feature.steps.find((s) => s.step_name === name);
  if (!found) throw new Error(`no feature step ${name}`);
  return { ...found, models };
}

/** A signed-in `runner` subscription of `providerKey` with one window `usedPercent` full, resetting at 5 000 when it is full. */
export function subscription(runner: RunnerKind, usedPercent: number, providerKey: RunnerKind = runner): Subscription {
  const window = { id: `${runner}/5h`, label: '5-hour limit', scope: null, usedPercent, resetsAt: usedPercent === 100 ? 5_000 : null, status: null, polledAt: 0 };
  return {
    id: runner, label: runner, providerKey, launch: { command: runner, args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
    auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [window],
  };
}

/**
 * A host at time 0 where every model in `slots` is in the catalog and available, and each runner has one signed-in
 * subscription at `used[runner]` percent (0 when not given). `retired` models are listed as unavailable.
 */
export function host(
  slots: readonly StepSlotConfig[],
  used: Partial<Record<RunnerKind, number>> = {},
  retired: readonly StepSlotConfig[] = [],
): Availability {
  const runners = [...new Set(slots.map((slot) => slot.runner))];
  return {
    catalog: [
      ...slots.map((slot) => ({ runner: slot.runner, model: slot.model, available: true })),
      ...retired.map((slot) => ({ runner: slot.runner, model: slot.model, available: false })),
    ],
    subscriptions: runners.map((runner) => subscription(runner, used[runner] ?? 0)),
    now: 0,
  };
}
