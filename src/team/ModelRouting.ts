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

/** Where a turn can run: a runner and one of its models (undefined: the runner's default). */
export interface Route {
  runner: string;
  model?: string;
}

/**
 * A fallback entry as a route: `Runner/model` on another runner (any provider), or a
 * plain model on the agent's own runner. `runners`: the configured runners' names.
 */
export function parseRoute(entry: string, ownRunner: string, runners: string[]): Route {
  const runner = runners.find(r => entry.startsWith(`${r}/`));
  return runner ? { runner, model: entry.slice(runner.length + 1) || undefined } : { runner: ownRunner, model: entry };
}

/** A route as a fallback entry (`Runner/model` unless it is on the agent's own runner). */
export function routeEntry(route: Route, ownRunner: string): string {
  return route.runner === ownRunner ? route.model ?? '' : `${route.runner}/${route.model ?? ''}`;
}

/** An agent's routes in order: its own runner and model, then its fallbacks (each once). */
export function routeOrder(def: { agent: string; model?: string; fallbacks?: string[] }, runners: string[]): Route[] {
  const routes = [{ runner: def.agent, model: def.model }, ...(def.fallbacks ?? []).map(f => parseRoute(f, def.agent, runners))];
  const key = (r: Route) => `${r.runner}\n${(r.model ?? '').toLowerCase()}`;
  return routes.filter((r, i) => routes.findIndex(x => key(x) === key(r)) === i);
}

export interface RouteChoice {
  /** Index of the route to start on, in `routeOrder`. */
  index: number;
  route: Route;
  /** Routes passed over, with the limit that blocked each. */
  skipped: Array<{ route: Route; limit: UsageLimit }>;
}

/** The first route whose usage limit is not used up; all blocked keeps the first. */
export function chooseRoute(routes: Route[], blockedBy: (route: Route) => UsageLimit | undefined): RouteChoice {
  const skipped: RouteChoice['skipped'] = [];
  for (const [index, route] of routes.entries()) {
    const limit = route.model || index > 0 ? blockedBy(route) : undefined;
    if (!limit) { return { index, route, skipped }; }
    skipped.push({ route, limit });
  }
  return { index: 0, route: routes[0], skipped };
}

/** "gemini-4-carbon on Antigravity" (the runner only when it is not the agent's own). */
export function routeLabel(route: Route, ownRunner: string): string {
  const model = route.model ?? "the runner's default";
  return route.runner === ownRunner ? model : `${model} on ${route.runner}`;
}

/** Errors that mean "this model or account is out of quota for now". */
export const RATE_LIMIT = /rate.?limit|usage limit|quota|429|too many requests|overloaded|resource.?exhausted|limit reached|out of (?:extra )?usage/i;

export function describeSkip(agent: string, choice: RouteChoice, ownRunner: string): string {
  const why = choice.skipped.map(s => `${routeLabel(s.route, ownRunner)} (${s.limit.label} at ${Math.round(s.limit.usedPercent)}%)`).join(', ');
  return `_${agent}: ${why} ${choice.skipped.length > 1 ? 'are' : 'is'} used up, so this turn runs on **${routeLabel(choice.route, ownRunner)}**._`;
}
