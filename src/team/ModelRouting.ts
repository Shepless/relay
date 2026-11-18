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

// ---- Smart and ensemble routing ----------------------------------------------

export type Thoroughness = 'fast' | 'balanced' | 'thorough';
export type ModelProviderFamily = 'Anthropic' | 'Google' | 'OpenAI' | 'Other';

export interface RoutingNeed { tier?: 'fast' | 'deep'; thoroughness?: Thoroughness; diverseFrom?: Route; minEffort?: string }

export interface PlannedRouteChoice extends RouteChoice { provider: ModelProviderFamily; effort?: string; reason?: string; fallbackReason?: string }

export interface PlanOptions {
  catalogLookup?: (runner: string) => Array<{ id: string; provider: string }>;
  effortsLookup?: (runner: string) => string[];
  defaultEffort?: string;
  /** Models on other configured runners, tried after the agent's own routes for a rival family. */
  extraCandidates?: Route[];
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const rank = (e: string | undefined) => (e ? EFFORTS.indexOf(e.toLowerCase()) : -1);

function familyOfText(text: string): ModelProviderFamily | undefined {
  const t = text.toLowerCase();
  if (/claude|opus|sonnet|haiku|fable|anthropic/.test(t)) { return 'Anthropic'; }
  if (/gemini|carbon|argon|hydrogen|flash|orchestrator|google/.test(t)) { return 'Google'; }
  if (/gpt|openai|codex|\bo[134]\b|\bo[134]-/.test(t)) { return 'OpenAI'; }
  return undefined;
}

/** The model maker of a route: from the runner's catalog, else words in the model id, else the runner's name. */
export function modelProviderOf(route: Route, catalogLookup?: (runner: string) => Array<{ id: string; provider: string }>): ModelProviderFamily {
  if (route.model && catalogLookup) {
    const entry = catalogLookup(route.runner).find(e => e.id.toLowerCase() === route.model!.toLowerCase());
    const fam = entry && familyOfText(entry.provider);
    if (fam) { return fam; }
  }
  const byModel = route.model ? familyOfText(route.model) : undefined;
  if (byModel) { return byModel; }
  const r = route.runner.toLowerCase();
  if (/claude/.test(r)) { return 'Anthropic'; }
  if (/antigravity|gemini/.test(r)) { return 'Google'; }
  if (/codex|openai/.test(r)) { return 'OpenAI'; }
  return 'Other';
}

/** A small, fast model (Haiku, Flash, mini...). */
export function isFastTierModel(model: string | undefined): boolean {
  return !!model && /haiku|flash|hydrogen|mini|nano|lite/i.test(model);
}

/**
 * `current` raised to at least `floor` (low < medium < high < xhigh < max), snapped to the
 * lowest supported effort at or above it (the highest supported when none is).
 */
export function effortAtLeast(current: string | undefined, floor: string | undefined, supportedEfforts?: string[]): string | undefined {
  const target = rank(floor) > rank(current) ? floor!.toLowerCase() : current;
  if (!target || !supportedEfforts?.length || rank(target) < 0) { return target; }
  const supported = supportedEfforts.filter(e => rank(e) >= 0).sort((a, b) => rank(a) - rank(b));
  if (!supported.length) { return target; }
  return supported.find(e => rank(e) >= rank(target)) ?? supported[supported.length - 1];
}

const routeKey = (r: Route) => `${r.runner}\n${(r.model ?? '').toLowerCase()}`;

/**
 * Where a turn runs, in three passes: the tier (fast models first for a fast job, unless
 * its effort floor is high), a different model family than `diverseFrom` (a critic should
 * not share the generator's blind spots), then quota (used-up routes skipped).
 */
export function planRoute(routes: Route[], blockedBy: (route: Route) => UsageLimit | undefined, need: RoutingNeed = {}, opts: PlanOptions = {}): PlannedRouteChoice {
  const fast = (need.tier === 'fast' || need.thoroughness === 'fast') && rank(need.minEffort) < rank('high');
  const ordered = fast ? [...routes.filter(r => isFastTierModel(r.model)), ...routes.filter(r => !isFastTierModel(r.model))] : routes;
  const finish = (choice: RouteChoice, extra: Partial<PlannedRouteChoice> = {}): PlannedRouteChoice => {
    const effort = effortAtLeast(opts.defaultEffort, need.minEffort, opts.effortsLookup?.(choice.route.runner));
    return { ...choice, index: Math.max(0, routes.findIndex(r => routeKey(r) === routeKey(choice.route))), provider: modelProviderOf(choice.route, opts.catalogLookup), ...(effort ? { effort } : {}), ...extra };
  };
  const blocked = (r: Route, i: number) => (r.model || i > 0 ? blockedBy(r) : undefined);
  if (need.diverseFrom && (need.thoroughness ?? 'balanced') !== 'fast') {
    const gen = modelProviderOf(need.diverseFrom, opts.catalogLookup);
    const seen = new Set<string>();
    const pool = [...ordered, ...(opts.extraCandidates ?? [])].filter(r => !seen.has(routeKey(r)) && !!seen.add(routeKey(r)));
    const rivals = pool.filter(r => { const p = modelProviderOf(r, opts.catalogLookup); return p !== gen && p !== 'Other'; });
    const skipped: RouteChoice['skipped'] = [];
    for (const r of rivals) {
      const limit = blockedBy(r);
      if (!limit) { return finish({ index: 0, route: r, skipped }, { reason: `cross-checking ${need.diverseFrom.model ?? need.diverseFrom.runner} (${gen})` }); }
      skipped.push({ route: r, limit });
    }
    const fallbackReason = rivals.length ? 'rival-family routes out of quota' : 'single model family available';
    const choice = chooseRoute(ordered, r => blocked(r, routes.indexOf(r)));
    return finish({ ...choice, skipped: [...skipped, ...choice.skipped] }, { fallbackReason });
  }
  return finish(chooseRoute(ordered, r => blocked(r, routes.indexOf(r))));
}

/**
 * Critics for a thorough job: up to two routes from different model families (rivals to
 * `diverseFrom` first), never the same family twice; one route otherwise.
 */
export function planEnsembleRoutes(routes: Route[], blockedBy: (route: Route) => UsageLimit | undefined, need: RoutingNeed = {}, opts: PlanOptions = {}): PlannedRouteChoice[] {
  const first = planRoute(routes, blockedBy, need, opts);
  if (need.thoroughness !== 'thorough') { return [first]; }
  const seen = new Set<string>();
  const pool = [...routes, ...(opts.extraCandidates ?? [])].filter(r => !seen.has(routeKey(r)) && !!seen.add(routeKey(r)));
  const second = pool.find(r => {
    const p = modelProviderOf(r, opts.catalogLookup);
    return p !== first.provider && p !== 'Other' && !blockedBy(r);
  });
  if (!second) { return [{ ...first, fallbackReason: first.fallbackReason ?? 'single model family available' }]; }
  const effort = effortAtLeast(opts.defaultEffort, need.minEffort, opts.effortsLookup?.(second.runner));
  return [first, {
    index: Math.max(0, routes.findIndex(r => routeKey(r) === routeKey(second))), route: second, skipped: [],
    provider: modelProviderOf(second, opts.catalogLookup), ...(effort ? { effort } : {}), reason: 'second model family for a thorough check',
  }];
}
