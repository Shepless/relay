import * as vscode from 'vscode';

/**
 * Every Relay setting's default, written once. They are also the defaults VS Code shows in its settings
 * (package.json); a test keeps the two the same.
 */
export const DEFAULTS = {
  'permissions': 'auto',
  'continueAfterRestart': true,
  'fallbacks.switchAtPercent': 95,
  'chats.doneAfterDays': 3,
  'plan.buildAtOnce': 3,
  'plan.review': 'required',
  'review.outcome': 'never',
  'plan.addWhenChecked': true,
  'plan.tickWhenDone': true,
  'health.watch': true,
  'openFull': true,
  'knowledge.checkSources': true,
  'knowledge.upkeep': 'automatic',
  'knowledge.deepWhenShareFlagged': 0.34,
  'knowledge.deepPerDay': 1,
  'knowledge.deepBelowUsagePercent': 70,
  'knowledge.quickRunsOn': '',
  'knowledge.deepRunsOn': '',
} as const;

type Key = keyof typeof DEFAULTS;
type Widen<T> = T extends boolean ? boolean : T extends number ? number : T extends string ? string : T;

/** A setting as the user has it, or its default. */
export function setting<K extends Key>(key: K): Widen<(typeof DEFAULTS)[K]> {
  return (vscode.workspace.getConfiguration('relay').get(key) ?? DEFAULTS[key]) as Widen<(typeof DEFAULTS)[K]>;
}

const clamp = (value: number, low: number, high: number, fallback: number) => (Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback);
const DAY = 24 * 60 * 60 * 1000;

/** The settings Relay reads, each in its one form (limits applied, units turned into what the code uses). */
export const settings = {
  permissions: (): 'auto' | 'ask' => (setting('permissions') === 'ask' ? 'ask' : 'auto'),
  continueAfterRestart: () => setting('continueAfterRestart'),
  switchAtPercent: () => clamp(Number(setting('fallbacks.switchAtPercent')), 1, 100, DEFAULTS['fallbacks.switchAtPercent']),
  chatsDoneAfterMs: () => clamp(Number(setting('chats.doneAfterDays')), 0, 3650, DEFAULTS['chats.doneAfterDays']) * DAY,
  /** How many slices may be built at once: 1 to 8. */
  buildAtOnce: () => Math.round(clamp(Number(setting('plan.buildAtOnce')), 1, 8, DEFAULTS['plan.buildAtOnce'])),
  addWhenChecked: () => setting('plan.addWhenChecked'),
  /** A slice's plan must be agreed by the owner before it is built ('required'), or is taken as written ('off'). */
  planReview: (): 'required' | 'off' => (setting('plan.review') === 'off' ? 'off' : 'required'),
  /** When the owner reviews an outcome before it is merged: never, each slice, or each milestone. */
  outcomeReview: (): 'never' | 'slice' | 'milestone' => ((value) => (value === 'slice' || value === 'milestone' ? value : 'never'))(setting('review.outcome')),
  tickWhenDone: () => setting('plan.tickWhenDone'),
  healthWatch: () => setting('health.watch'),
  /** Relay opens filling the window. */
  openFull: () => setting('openFull') !== false,
  checkKnowledgeSources: () => setting('knowledge.checkSources'),
  upkeep: () => {
    const mode = setting('knowledge.upkeep');
    return {
      mode: (mode === 'ask' || mode === 'off' ? mode : 'automatic') as 'automatic' | 'ask' | 'off',
      deepShare: clamp(Number(setting('knowledge.deepWhenShareFlagged')), 0.05, 1, DEFAULTS['knowledge.deepWhenShareFlagged']),
      deepPerDay: clamp(Number(setting('knowledge.deepPerDay')), 0, 100, DEFAULTS['knowledge.deepPerDay']),
      deepBelowUsage: clamp(Number(setting('knowledge.deepBelowUsagePercent')), 1, 100, DEFAULTS['knowledge.deepBelowUsagePercent']),
    };
  },
  quickRunsOn: () => setting('knowledge.quickRunsOn'),
  deepRunsOn: () => setting('knowledge.deepRunsOn'),
};
