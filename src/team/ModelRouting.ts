import type { UsageLimit } from '../shared/contracts/usage';
import { parseName } from '../config/AgentNames';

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
    const named = limitModels(l.label, runnerWords);
    return !named.length || named.some(w => modelWords.has(w));
  });
}

/**
 * The models a limit's label names ("Weekly Fable limit" → fable), from the runner's model words: none for a limit
 * of the whole tool ("Weekly limit", "Weekly limit (incl. extra usage)"), which then applies to every model.
 */
export function limitModels(label: string, runnerWords: Set<string>): string[] {
  return words(label).filter(w => !GENERIC.has(w) && runnerWords.has(w));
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

/** A route's identity: its runner and model (case-insensitive). */
export const routeKey = (r: Route) => `${r.runner}\n${(r.model ?? '').toLowerCase()}`;

/** Each skipped route once (the first limit seen for it). */
function uniqueSkipped(skipped: RouteChoice['skipped']): RouteChoice['skipped'] {
  const seen = new Set<string>();
  return skipped.filter(s => !seen.has(routeKey(s.route)) && !!seen.add(routeKey(s.route)));
}

/**
 * The chat notice for where a turn runs, or '' when there is nothing to say. "Used up" is
 * said only of routes a usage limit really blocked; a route picked on purpose (a rival
 * family, a fast tier: `reason`) is never called used up. `suppressPureReorder`: a picked
 * route with nothing skipped says nothing (a subagent block's header already shows why).
 */
export function describeSkip(
  agent: string,
  choice: RouteChoice & { reason?: string; fallbackReason?: string },
  ownRunner: string,
  options: { suppressPureReorder?: boolean } = {},
): string {
  const skipped = uniqueSkipped(choice.skipped);
  const running = `**${routeLabel(choice.route, ownRunner)}**`;
  if (!skipped.length) {
    return choice.reason && !options.suppressPureReorder ? `_${agent}: running on ${running} (${choice.reason})._` : '';
  }
  const whyBlocked = skipped.map(s => `${routeLabel(s.route, ownRunner)} (${s.limit.label} at ${Math.round(s.limit.usedPercent)}%)`).join(', ');
  const verb = skipped.length > 1 ? 'are' : 'is';
  // Every route blocked: the turn tries its chosen route anyway (often the first)
  if (skipped.some(s => routeKey(s.route) === routeKey(choice.route))) {
    return `_${agent}: every configured route is at its usage limit (${whyBlocked}); trying ${running} anyway._`;
  }
  if (choice.reason) { return `_${agent}: ${whyBlocked} ${verb} used up; running on ${running} (${choice.reason})._`; }
  if (choice.fallbackReason) { return `_${agent}: ${whyBlocked} ${verb} used up (${choice.fallbackReason}), so this turn runs on ${running}._`; }
  return `_${agent}: ${whyBlocked} ${verb} used up, so this turn runs on ${running}._`;
}

/**
 * The order a turn tries routes in when a usage limit stops it mid-turn: the chosen route
 * first (it may be outside `routes`: a rival on another runner), then the other routes in
 * priority order, each once. Routes already known to be blocked are left out, since a
 * retry there would fail the same way; when every route was blocked, only the chosen one.
 */
export function executionRoutes(routes: Route[], choice?: RouteChoice): Route[] {
  if (!routes.length) { return []; }
  if (!choice) { return routes; }
  const chosen = routeKey(choice.route);
  const blocked = new Set(choice.skipped.map(s => routeKey(s.route)));
  if (blocked.has(chosen)) { return [choice.route]; }
  const seen = new Set<string>([chosen]);
  return [choice.route, ...routes.filter(r => !blocked.has(routeKey(r)) && !seen.has(routeKey(r)) && !!seen.add(routeKey(r)))];
}

/** What a label needs of a session manager (a test's fake may have no `getSession`). */
export interface SessionLookup {
  getSession?(sessionId: string): { agentName: string; configOptions?: readonly object[] | null } | undefined;
}

/**
 * "Claude Code · opus (high) · cross-checking gpt-5 (OpenAI)": the runner the session really
 * runs on (a runner copy, `Reviewer@Claude Code#2`, names it; never the agent's home runner),
 * its current model and effort, and why the route was planned. `route`: the planned route, for
 * a session that reports no model. The agent's own model and effort count only on its own runner.
 */
export function formatSessionModelLabel(
  sessions: SessionLookup | undefined, sessionId: string | undefined,
  fallbackDef?: { agent?: string; model?: string; effort?: string }, reason?: string, route?: Route,
): string | undefined {
  const info = sessionId && typeof sessions?.getSession === 'function' ? sessions.getSession(sessionId) : undefined;
  const runner = info ? parseName(info.agentName).runner ?? fallbackDef?.agent ?? route?.runner : route?.runner ?? fallbackDef?.agent;
  const opt = (category: string) => {
    const o = info?.configOptions?.find(c => (c as { category?: unknown }).category === category) as { currentValue?: unknown } | undefined;
    return o && o.currentValue !== undefined && o.currentValue !== null ? String(o.currentValue) : undefined;
  };
  const home = !!runner && runner === fallbackDef?.agent;
  const model = opt('model') ?? route?.model ?? (home ? fallbackDef?.model : undefined);
  const effort = opt('thought_level') ?? (home ? fallbackDef?.effort : undefined);
  const label = [runner, model && (effort ? `${model} (${effort})` : model), reason].filter(Boolean).join(' · ');
  return label || undefined;
}

/**
 * Run a turn on `routes` in order (see `executionRoutes`), moving to the next only when the
 * turn failed on a usage limit (`RATE_LIMIT`) and was not cancelled. `onRetry` runs before
 * each later route (a notice in the chat). Returns the last outcome and the route it ran on.
 */
export async function runWithRateLimitRetry<T extends { error?: string }>(
  routes: Route[],
  run: (route: Route | undefined, attempt: number) => Promise<T>,
  opts: { cancelled?: () => boolean; onRetry?: (route: Route, attempt: number) => void } = {},
): Promise<{ outcome: T; route: Route | undefined }> {
  let route: Route | undefined = routes[0];
  let outcome = await run(route, 0);
  for (let i = 1; i < routes.length; i++) {
    if (!outcome.error || !RATE_LIMIT.test(outcome.error) || opts.cancelled?.()) { break; }
    route = routes[i];
    opts.onRetry?.(route, i);
    outcome = await run(route, i);
  }
  return { outcome, route };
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
  // ("mini" as a word of its own: "gemini" is not a small model)
  return !!model && /haiku|flash|hydrogen|nano|lite|(^|[^a-z])mini($|[^a-z])/i.test(model);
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
    return finish({ ...choice, skipped: uniqueSkipped([...skipped, ...choice.skipped]) }, { fallbackReason });
  }
  const choice = chooseRoute(ordered, r => blocked(r, routes.indexOf(r)));
  // (a fast model put ahead of the agent's own: say so, so a later route is never read as a quota skip)
  const promoted = fast && isFastTierModel(choice.route.model) && !!routes[0] && routeKey(choice.route) !== routeKey(routes[0]) && !isFastTierModel(routes[0].model);
  return finish(choice, promoted ? { reason: 'fast tier' } : {});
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
  // (second-family routes passed over for their usage limit are recorded as skipped)
  const skipped: RouteChoice['skipped'] = [];
  const second = pool.find(r => {
    const p = modelProviderOf(r, opts.catalogLookup);
    if (p === first.provider || p === 'Other') { return false; }
    const limit = blockedBy(r);
    if (limit) { skipped.push({ route: r, limit }); }
    return !limit;
  });
  if (!second) { return [{ ...first, fallbackReason: first.fallbackReason ?? 'single model family available' }]; }
  const effort = effortAtLeast(opts.defaultEffort, need.minEffort, opts.effortsLookup?.(second.runner));
  return [first, {
    index: Math.max(0, routes.findIndex(r => routeKey(r) === routeKey(second))), route: second, skipped,
    provider: modelProviderOf(second, opts.catalogLookup), ...(effort ? { effort } : {}), reason: 'second model family for a thorough check',
  }];
}
