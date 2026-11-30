/**
 * Every Relay setting's default and how each is read, written once for both places Relay runs: the VS Code
 * extension (values from VS Code's settings, src/host/settings.ts) and the app (values from Relay's own files,
 * src/app/engine/settings.ts). A test keeps the defaults the same as the ones VS Code shows (package.json).
 */
export const DEFAULTS = {
  'permissions': 'auto',
  'fallbacks.switchAtPercent': 95,
  'chats.doneAfterDays': 3,
  'plan.buildAtOnce': 4,
  'review.effortFollowsSize': true,
  'tests.fullRunBudget': 3,
  /** How many of Relay's own test runs may run at once on this computer, across every project (`TestSlots`): 0 is decided by the computer, one up to 12 cores. Read by the app's main process. */
  'tests.runsAtOnce': 0,
  'plan.tickWhenDone': true,
  'release.byItself': false,
  'merge.pullRequests': false,
  'health.watch': true,
  'knowledge.checkSources': true,
  'knowledge.deepWhenShareFlagged': 0.34,
  'knowledge.deepPerDay': 1,
  'knowledge.deepBelowUsagePercent': 70,
  'knowledge.quickRunsOn': '',
  'knowledge.deepRunsOn': '',
} as const;

/** The AI tools Relay comes with (`relay.agents` when it isn't set). A test keeps it the same as VS Code shows. */
export const DEFAULT_AGENTS: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {"Claude Code": {"command": "npx", "args": ["@agentclientprotocol/claude-agent-acp@0.113.0"], "env": {}}, "Antigravity": {"command": "agy", "args": ["acp"], "env": {}}};

export type SettingKey = keyof typeof DEFAULTS;
type Widen<T> = T extends boolean ? boolean : T extends number ? number : T extends string ? string : T;
export type SettingValue<K extends SettingKey> = Widen<(typeof DEFAULTS)[K]>;

/** The settings that belong to one project (in the app: the project's own settings file, over the global one). */
export const PROJECT_KEYS: readonly SettingKey[] = ['plan.buildAtOnce', 'plan.tickWhenDone', 'release.byItself', 'merge.pullRequests', 'review.effortFollowsSize', 'tests.fullRunBudget'];

const clamp = (value: number, low: number, high: number, fallback: number) => (Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback);
const DAY = 24 * 60 * 60 * 1000;

/**
 * The settings Relay reads, each in its one form (limits applied, units turned into what the code uses), from
 * whatever `get` returns for a key, or its default when it returns nothing.
 */
export function readSettings(get: (key: SettingKey) => unknown) {
  const setting = <K extends SettingKey>(key: K): SettingValue<K> => (get(key) ?? DEFAULTS[key]) as SettingValue<K>;
  return {
    setting,
    permissions: (): 'auto' | 'ask' => (setting('permissions') === 'ask' ? 'ask' : 'auto'),
    switchAtPercent: () => clamp(Number(setting('fallbacks.switchAtPercent')), 1, 100, DEFAULTS['fallbacks.switchAtPercent']),
    chatsDoneAfterMs: () => clamp(Number(setting('chats.doneAfterDays')), 0, 3650, DEFAULTS['chats.doneAfterDays']) * DAY,
    /** How many slices may be built at once: 1 to 8. */
    buildAtOnce: () => Math.round(clamp(Number(setting('plan.buildAtOnce')), 1, 8, DEFAULTS['plan.buildAtOnce'])),
    tickWhenDone: () => setting('plan.tickWhenDone'),
    /** A milestone is released when its last slice is merged, without the owner's go, and said afterwards (off: their go is the final approval). */
    releaseByItself: () => setting('release.byItself') === true,
    /** A slice that passed its tests and its check is put up as a pull request, in place of being merged by Relay (off by default). */
    pullRequests: () => setting('merge.pullRequests') === true,
    /** A check's agents think as hard as its size asks (D.7): the quick evidence check fast and low, a Risky one high. */
    effortFollowsSize: () => setting('review.effortFollowsSize') !== false,
    /** The full test run's budget, in minutes: 1 to 60 (D.6). */
    fullRunBudget: () => clamp(Number(setting('tests.fullRunBudget')), 1, 60, DEFAULTS['tests.fullRunBudget']),
    healthWatch: () => setting('health.watch'),
    checkKnowledgeSources: () => setting('knowledge.checkSources'),
    // (knowledge is kept up to date by Relay itself, always: there is no asking first and no turning it off)
    upkeep: () => {
      return {
        deepShare: clamp(Number(setting('knowledge.deepWhenShareFlagged')), 0.05, 1, DEFAULTS['knowledge.deepWhenShareFlagged']),
        deepPerDay: clamp(Number(setting('knowledge.deepPerDay')), 0, 100, DEFAULTS['knowledge.deepPerDay']),
        deepBelowUsage: clamp(Number(setting('knowledge.deepBelowUsagePercent')), 1, 100, DEFAULTS['knowledge.deepBelowUsagePercent']),
      };
    },
    quickRunsOn: () => setting('knowledge.quickRunsOn'),
    deepRunsOn: () => setting('knowledge.deepRunsOn'),
  };
}
