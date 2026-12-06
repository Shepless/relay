import { z } from 'zod';
import { DEFAULTS, MODEL_TIERS, parseTierPool, readSettings, SETTING_LIMITS, TIER_EFFORTS, TIER_POOL_KEYS, type ModelTier, type SettingKey } from '../settings';

const tierEffortSchema = z.enum(TIER_EFFORTS);
/** The three global model tiers as Settings shows them: each tier's ordered pool of "Tool/model" (empty: not set) and its effort. */
export const modelTiersSchema = z.object({
  fast: z.array(z.string()),
  standard: z.array(z.string()),
  deep: z.array(z.string()),
  effort: z.object({ fast: tierEffortSchema, standard: tierEffortSchema, deep: tierEffortSchema }),
});
export type ModelTiersView = z.infer<typeof modelTiersSchema>;
/** What Settings saves of the tiers: any of the pools (an empty one clears that tier) and any of the efforts. */
export const modelTiersChangeSchema = z.object({
  fast: z.array(z.string()).optional(),
  standard: z.array(z.string()).optional(),
  deep: z.array(z.string()).optional(),
  effort: z.object({ fast: tierEffortSchema, standard: tierEffortSchema, deep: tierEffortSchema }).partial().optional(),
});
export type ModelTiersChange = z.infer<typeof modelTiersChangeSchema>;

const tierEffortKey = (tier: ModelTier) => `modelTiers.${tier}Effort` as SettingKey;

/**
 * The model tiers as the settings hold them, read by the one reader (`readSettings`): each pool as `parseTierPool`
 * reads it, and each effort as `modelTiers()` keeps it (asked with a pool in place, so a tier's effort is read even
 * while no tier has a pool of its own).
 */
export function modelTiersOf(get: (key: SettingKey) => unknown): ModelTiersView {
  const { setting } = readSettings(get);
  const pools = Object.fromEntries(MODEL_TIERS.map((tier) => [tier, parseTierPool(setting(TIER_POOL_KEYS[tier]))])) as Record<ModelTier, string[]>;
  const read = readSettings((key) => (key === TIER_POOL_KEYS.fast ? 'any/model' : get(key))).modelTiers();
  return { ...pools, effort: read?.effort ?? { fast: DEFAULTS['modelTiers.fastEffort'], standard: DEFAULTS['modelTiers.standardEffort'], deep: DEFAULTS['modelTiers.deepEffort'] } };
}

/**
 * What saving a tiers change writes, checked as Lead's `project_setting_set` checks the same settings: each pool entry
 * an AI tool and a model (`poolProblem` adds the check that its AI tool is set up), each effort one of
 * `SETTING_LIMITS`'. The first problem is said and nothing is written.
 */
export function modelTierWrites(change: unknown, poolProblem: (entries: string[]) => string | null): { problem: string } | { writes: Array<[SettingKey, string]> } {
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    return { problem: 'That is not a change to the model tiers.' };
  }
  const given = change as Record<string, unknown>;
  const writes: Array<[SettingKey, string]> = [];
  for (const tier of MODEL_TIERS) {
    const pool = given[tier];
    if (pool === undefined) {
      continue;
    }
    const key = TIER_POOL_KEYS[tier];
    if (!Array.isArray(pool) || pool.some((entry) => typeof entry !== 'string')) {
      return { problem: `${key} is a list of AI tools and models, as "Claude Code/haiku"` };
    }
    const entries = parseTierPool(pool);
    const wrong = entries.find((entry) => !entry.includes('/'));
    const problem = wrong ? `each of ${key} is an AI tool and a model, as "Claude Code/haiku", not "${wrong}"` : entries.length ? poolProblem(entries) : null;
    if (problem) {
      return { problem };
    }
    writes.push([key, entries.join(', ')]);
  }
  if (given.effort !== undefined) {
    if (!given.effort || typeof given.effort !== 'object' || Array.isArray(given.effort)) {
      return { problem: 'Each tier\'s effort is one of low, medium, high.' };
    }
    const efforts = given.effort as Record<string, unknown>;
    for (const tier of MODEL_TIERS) {
      const value = efforts[tier];
      if (value === undefined) {
        continue;
      }
      const key = tierEffortKey(tier);
      const limit = SETTING_LIMITS[key];
      const words = limit && 'oneOf' in limit ? limit.oneOf : TIER_EFFORTS;
      if (typeof value !== 'string' || !words.includes(value)) {
        return { problem: `${key} is one of ${words.join(', ')}, not "${String(value)}"` };
      }
      writes.push([key, value]);
    }
  }
  return { writes };
}
