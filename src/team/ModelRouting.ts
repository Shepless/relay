import type { UsageLimit } from '../core/AgentStatus';

/**
 * Which model an agent's turn runs on: its file's model, else the first of its
 * `fallbacks` whose usage limit is not used up. Works for any runner: a limit is
 * matched to models by the words in its label ("Weekly · Fable" → Fable models,
 * "Gemini · Weekly limit" → Gemini models); a label naming no model ("Weekly
 * limit", "5-hour limit") applies to every model of the runner.
 */

/** Words in limit labels that never name a model. */
const GENERIC = new Set(['weekly', 'week', 'daily', 'day', 'monthly', 'month', 'hour', 'hours', 'limit', 'limits', 'all', 'models', 'model', 'current', 'session', 'usage', 'and', 'the', 'per']);

export function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 3);
}

/**
 * The limits that apply to a model. `runnerWords`: words of every model the runner
 * offers (ids, names, families, providers); `modelWords`: those of this model.
 */
export function limitsFor(limits: UsageLimit[], runnerWords: Set<string>, modelWords: Set<string>): UsageLimit[] {
  return limits.filter(l => {
    const named = words(l.label).filter(w => !GENERIC.has(w) && runnerWords.has(w));
    return !named.length || named.some(w => modelWords.has(w));
  });
}

/** The first limit that blocks a model: used up (or at `atPercent`), and not yet reset. */
export function blockingLimit(limits: UsageLimit[], atPercent: number, now = Date.now()): UsageLimit | undefined {
  return limits.find(l => (l.usedPercent >= atPercent || l.status === 'rejected') && !(l.resetsAt && l.resetsAt <= now));
}

export interface ModelChoice {
  /** Model to run on (undefined: the runner's own default). */
  model: string | undefined;
  /** Models passed over, with the limit that blocked each. */
  skipped: Array<{ model: string; limit: UsageLimit }>;
}

/**
 * Pick from the agent's models in order (`[model, ...fallbacks]`). When every one is
 * blocked the first is kept: the runner then says what is wrong.
 */
export function chooseModel(models: Array<string | undefined>, blockedBy: (model: string) => UsageLimit | undefined): ModelChoice {
  const skipped: ModelChoice['skipped'] = [];
  for (const model of models) {
    const limit = model ? blockedBy(model) : undefined;
    if (!limit) { return { model, skipped }; }
    skipped.push({ model: model!, limit });
  }
  return { model: models[0], skipped };
}

/** An agent's models in order: its own, then its fallbacks. */
export function modelOrder(def: { model?: string; fallbacks?: string[] } | undefined): Array<string | undefined> {
  return [def?.model, ...(def?.fallbacks ?? [])].filter((m, i, all) => i === 0 || (m && all.indexOf(m) === i));
}

/** Errors that mean "this model or account is out of quota for now". */
export const RATE_LIMIT = /rate.?limit|usage limit|quota|429|too many requests|overloaded|resource.?exhausted|limit reached|out of (?:extra )?usage/i;

export function describeSkip(agent: string, skipped: ModelChoice['skipped'], model: string | undefined): string {
  const why = skipped.map(s => `${s.model} (${s.limit.label} at ${Math.round(s.limit.usedPercent)}%)`).join(', ');
  return `_${agent}: ${why} ${skipped.length > 1 ? 'are' : 'is'} used up, so this turn runs on **${model ?? 'the runner\'s default'}**._`;
}
