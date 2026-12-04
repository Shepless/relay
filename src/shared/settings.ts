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
  /**
   * The three global model tiers (`ModelTiersConfig`): each an ordered list of "Tool/model", comma separated. A fresh
   * install ships these pools (what Relay's own agents run on); a pool the owner saved as '' stays empty.
   */
  'modelTiers.fast': 'Claude Code/haiku, Antigravity/gemini-4-hydrogen',
  'modelTiers.standard': 'Claude Code/opus, Antigravity/gemini-4-argon',
  'modelTiers.deep': 'Claude Code/fable, Antigravity/gemini-4-carbon',
  /** Each tier's default effort. */
  'modelTiers.fastEffort': 'low',
  'modelTiers.standardEffort': 'medium',
  'modelTiers.deepEffort': 'high',
} as const;

/** The global model tiers, fastest first: what each step of the work runs on (`tierForStep`). */
export const MODEL_TIERS = ['fast', 'standard', 'deep'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export const TIER_EFFORTS = ['low', 'medium', 'high'] as const;
export type TierEffort = (typeof TIER_EFFORTS)[number];
/** Each tier's ordered pool of "Tool/model" entries, and the effort each runs at. */
export type ModelTiersConfig = Record<ModelTier, string[]> & { effort: Record<ModelTier, TierEffort> };

/** A tier pool as written ("Claude Code/haiku, Antigravity/gemini-4-hydrogen"): its entries, in order, each once. */
export function parseTierPool(text: unknown): string[] {
  if (Array.isArray(text)) {
    return parseTierPool(text.map(String).join(','));
  }
  if (typeof text !== 'string') {
    return [];
  }
  const entries = text.split(',').map((entry) => entry.trim()).filter(Boolean);
  return entries.filter((entry, index) => entries.findIndex((other) => other.toLowerCase() === entry.toLowerCase()) === index);
}

/** The AI tools Relay comes with (`relay.agents` when it isn't set). A test keeps it the same as VS Code shows. */
export const DEFAULT_AGENTS: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {"Claude Code": {"command": "npx", "args": ["@agentclientprotocol/claude-agent-acp@0.113.0"], "env": {}}, "Antigravity": {"command": "agy", "args": ["acp"], "env": {}}};

export type SettingKey = keyof typeof DEFAULTS;
type Widen<T> = T extends boolean ? boolean : T extends number ? number : T extends string ? string : T;
export type SettingValue<K extends SettingKey> = Widen<(typeof DEFAULTS)[K]>;

/** The settings that belong to one project (in the app: the project's own settings file, over the global one). */
export const PROJECT_KEYS: readonly SettingKey[] = ['plan.buildAtOnce', 'plan.tickWhenDone', 'release.byItself', 'merge.pullRequests', 'review.effortFollowsSize', 'tests.fullRunBudget'];

/** Each setting in plain words, as Lead's one line names it ("Lead set how many slices are built at once to 2."). Every setting has one. */
export const SETTING_LABELS: Record<SettingKey, string> = {
  'permissions': 'whether agents ask before acting (auto or ask)',
  'fallbacks.switchAtPercent': 'the usage at which an agent moves to its fallback (percent)',
  'chats.doneAfterDays': 'the days after which a quiet chat is marked done',
  'plan.buildAtOnce': 'how many slices are built at once',
  'review.effortFollowsSize': 'effort following the check\'s size',
  'tests.fullRunBudget': 'the full test run\'s time budget (minutes)',
  'tests.runsAtOnce': 'how many of Relay\'s test runs may run at once on this computer (0: decided by its cores)',
  'plan.tickWhenDone': 'ticking a slice off when it is merged',
  'release.byItself': 'releasing by itself',
  'merge.pullRequests': 'pull requests in place of merging',
  'health.watch': 'Relay watching itself for bugs',
  'knowledge.checkSources': 'looking up newer releases of what knowledge cites',
  'knowledge.deepWhenShareFlagged': 'the share of a topic out of date that calls for deep research',
  'knowledge.deepPerDay': 'deep research runs a day',
  'knowledge.deepBelowUsagePercent': 'the usage below which deep research may run (percent)',
  'knowledge.quickRunsOn': 'what quick knowledge checks run on',
  'knowledge.deepRunsOn': 'what deep knowledge research runs on',
  'modelTiers.fast': 'the Fast model tier (in order)',
  'modelTiers.standard': 'the Standard model tier (in order)',
  'modelTiers.deep': 'the Deep model tier (in order)',
  'modelTiers.fastEffort': 'the Fast tier\'s effort',
  'modelTiers.standardEffort': 'the Standard tier\'s effort',
  'modelTiers.deepEffort': 'the Deep tier\'s effort',
};

/**
 * What each setting may be set to, beyond its kind (its default's): a number's range, or the words a text may be.
 * The one rule for reading a setting (`readSettings` keeps a value inside it) and for Lead's `project_setting_set`
 * (a value outside it is refused).
 */
export const SETTING_LIMITS: Partial<Record<SettingKey, { min: number; max: number; whole?: boolean } | { oneOf: readonly string[] }>> = {
  'permissions': { oneOf: ['auto', 'ask'] },
  'fallbacks.switchAtPercent': { min: 1, max: 100 },
  'chats.doneAfterDays': { min: 0, max: 3650 },
  'plan.buildAtOnce': { min: 1, max: 8, whole: true },
  'tests.fullRunBudget': { min: 1, max: 60, whole: true },
  'tests.runsAtOnce': { min: 0, max: 8, whole: true },
  'knowledge.deepWhenShareFlagged': { min: 0.05, max: 1 },
  'knowledge.deepPerDay': { min: 0, max: 100, whole: true },
  'knowledge.deepBelowUsagePercent': { min: 1, max: 100 },
  'modelTiers.fastEffort': { oneOf: TIER_EFFORTS },
  'modelTiers.standardEffort': { oneOf: TIER_EFFORTS },
  'modelTiers.deepEffort': { oneOf: TIER_EFFORTS },
};

/** The settings that hold a tier's pool, by tier. */
export const TIER_POOL_KEYS: Record<ModelTier, SettingKey> = { fast: 'modelTiers.fast', standard: 'modelTiers.standard', deep: 'modelTiers.deep' };
const TIER_EFFORT_KEYS: Record<ModelTier, SettingKey> = { fast: 'modelTiers.fastEffort', standard: 'modelTiers.standardEffort', deep: 'modelTiers.deepEffort' };

const clamp = (value: number, low: number, high: number, fallback: number) => (Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback);
/** A number setting as read: inside its range (`SETTING_LIMITS`), or its default. */
const within = (key: SettingKey, value: unknown): number => {
  const limit = SETTING_LIMITS[key] as { min: number; max: number };
  return clamp(Number(value), limit.min, limit.max, DEFAULTS[key] as number);
};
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
    switchAtPercent: () => within('fallbacks.switchAtPercent', setting('fallbacks.switchAtPercent')),
    chatsDoneAfterMs: () => within('chats.doneAfterDays', setting('chats.doneAfterDays')) * DAY,
    /** How many slices may be built at once: 1 to 8. */
    buildAtOnce: () => Math.round(within('plan.buildAtOnce', setting('plan.buildAtOnce'))),
    tickWhenDone: () => setting('plan.tickWhenDone'),
    /** A milestone is released when its last slice is merged, without the owner's go, and said afterwards (off: their go is the final approval). */
    releaseByItself: () => setting('release.byItself') === true,
    /** A slice that passed its tests and its check is put up as a pull request, in place of being merged by Relay (off by default). */
    pullRequests: () => setting('merge.pullRequests') === true,
    /** A check's agents think as hard as its size asks (D.7): the quick evidence check fast and low, a Risky one high. */
    effortFollowsSize: () => setting('review.effortFollowsSize') !== false,
    /** The full test run's budget, in minutes: 1 to 60 (D.6). */
    fullRunBudget: () => within('tests.fullRunBudget', setting('tests.fullRunBudget')),
    healthWatch: () => setting('health.watch'),
    checkKnowledgeSources: () => setting('knowledge.checkSources'),
    // (knowledge is kept up to date by Relay itself, always: there is no asking first and no turning it off)
    upkeep: () => {
      return {
        deepShare: within('knowledge.deepWhenShareFlagged', setting('knowledge.deepWhenShareFlagged')),
        deepPerDay: within('knowledge.deepPerDay', setting('knowledge.deepPerDay')),
        deepBelowUsage: within('knowledge.deepBelowUsagePercent', setting('knowledge.deepBelowUsagePercent')),
      };
    },
    /** What quick knowledge checks run on: the setting, else the first of the Fast tier at its effort, else Relay's usual (''). */
    quickRunsOn: () => setting('knowledge.quickRunsOn') || tierRunsOn('fast'),
    /** What deep knowledge research runs on: the setting, else the first of the Deep tier at its effort, else Relay's usual (''). */
    deepRunsOn: () => setting('knowledge.deepRunsOn') || tierRunsOn('deep'),
    /** The global model tiers (a fresh install has the shipped pools), or nothing when the owner emptied every pool. */
    modelTiers,
  };
  function modelTiers(): ModelTiersConfig | undefined {
    const pools = Object.fromEntries(MODEL_TIERS.map((tier) => [tier, parseTierPool(setting(TIER_POOL_KEYS[tier]))])) as Record<ModelTier, string[]>;
    if (!MODEL_TIERS.some((tier) => pools[tier].length)) {
      return undefined;
    }
    const effortOf = (tier: ModelTier): TierEffort => {
      const value = String(setting(TIER_EFFORT_KEYS[tier]) ?? '').toLowerCase();
      return (TIER_EFFORTS as readonly string[]).includes(value) ? (value as TierEffort) : (DEFAULTS[TIER_EFFORT_KEYS[tier]] as TierEffort);
    };
    return { ...pools, effort: { fast: effortOf('fast'), standard: effortOf('standard'), deep: effortOf('deep') } };
  }
  /**
   * The head of a tier's pool (on a fresh install, the shipped pool's first model), as knowledge upkeep names what it
   * runs on ("Tool/model@effort"). Only the first entry
   * is taken: knowledge checks do not fail over inside the pool or look at quota, and when that entry's AI tool is not
   * set up they run on Researcher's usual choice.
   */
  function tierRunsOn(tier: ModelTier): string {
    const tiers = modelTiers();
    const first = tiers?.[tier][0];
    return first && first.includes('/') ? `${first}@${tiers.effort[tier]}` : '';
  }
}
