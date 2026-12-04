import type { ModelTier, ModelTiersConfig } from '../shared/settings';
import { routeKey, type Route } from './ModelRouting';
import { hasRoom, nextRoute, pickRoute, type RoutePick, type RouteQuestion } from './RoutePick';

/**
 * The global model tiers (`relay.modelTiers`): which tier a step of the work runs on, fixed by the step and the agent,
 * and where in that tier's ordered pool it runs (quota first, then a different model family from the builder for a
 * check). Pure and deterministic: no retries and no escalation loops; one answer for one question.
 */

/** The roles that always think hard: the agent in charge (Lead), Architect, Security and Researcher. */
export const DEEP_ROLES = ['Architect', 'Security', 'Researcher'];

/** An agent, as far as its tier and effort go. */
export interface TierAgent {
  name: string;
  tier?: ModelTier;
  isDefault?: boolean;
  /** The agent file's own `effort:`. */
  effort?: string;
}

/** What a step is, as far as its tier goes. */
export interface TierStep {
  agent: TierAgent;
  /** The size of the check it is part of, for a reviewer. */
  review?: 'small' | 'normal' | 'ui' | 'risky';
  /** The review round (1 = the first check, 2+ = re-checking earlier findings). */
  round?: number;
  /** What a builder's turn is: a build, or the small fixes a check approved the work with (`fix`, always Fast). */
  step?: 'build' | 'fix';
}

/**
 * An agent's own tier: its file's `tier:` when set, else Deep for the agent in charge, Architect, Security and
 * Researcher, else Standard.
 */
export function defaultTierOf(agent: TierAgent): ModelTier {
  if (agent.tier) {
    return agent.tier;
  }
  return agent.isDefault || DEEP_ROLES.includes(agent.name) ? 'deep' : 'standard';
}

/**
 * THE rule for which tier a step runs on, in this order: the small fixes an "approve_with_fixes" leaves
 * (`step: 'fix'`) run Fast; a Round 2+ re-check runs Fast; a Risky check runs Deep; a Small check runs Fast;
 * everything else runs on the agent's own tier (`defaultTierOf`).
 */
export function tierForStep(step: TierStep): { tier: ModelTier; why: string } {
  if (step.step === 'fix') {
    return { tier: 'fast', why: 'small fixes after an approval' };
  }
  const round = step.round ?? 1;
  if (round > 1) {
    return { tier: 'fast', why: `a round ${round} re-check` };
  }
  if (step.review === 'risky') {
    return { tier: 'deep', why: 'a risky check' };
  }
  if (step.review === 'small') {
    return { tier: 'fast', why: 'a quick evidence check' };
  }
  const { agent } = step;
  if (agent.tier) {
    return { tier: agent.tier, why: `${agent.name}'s own tier` };
  }
  const tier = defaultTierOf(agent);
  if (tier === 'deep') {
    return { tier, why: `${agent.name}'s role` };
  }
  return { tier, why: step.review ? 'a round 1 check' : 'a normal build' };
}

/**
 * How hard a step thinks: the agent's own `effort` when it has one and the step landed on the agent's own tier
 * (`defaultTierOf`), else the chosen tier's effort.
 */
export function effortForStep(tiers: ModelTiersConfig, agent: TierAgent, chosenTier: ModelTier): string {
  return agent.effort && chosenTier === defaultTierOf(agent) ? agent.effort : tiers.effort[chosenTier];
}

/**
 * Which pool a step falls to next when its own pool has no room (with `spill`): its own first, then the others in
 * this order. Each route is asked once, so nothing loops.
 */
export const POOL_ORDER: Record<ModelTier, readonly ModelTier[]> = {
  fast: ['fast', 'standard', 'deep'],
  standard: ['standard', 'deep', 'fast'],
  deep: ['deep', 'standard', 'fast'],
};

/** The routes of each pool in `POOL_ORDER` for a tier, each route once (in the first pool that holds it). */
function spillPools(tiers: ModelTiersConfig, tier: ModelTier, runners: string[]): { tier: ModelTier; routes: Route[] }[] {
  const seen = new Set<string>();
  return POOL_ORDER[tier].map((pool) => ({
    tier: pool,
    routes: tierRoutes(tiers, pool, runners).filter((route) => {
      const key = routeKey(route);
      return seen.has(key) ? false : (seen.add(key), true);
    }),
  }));
}

/** A step's home route: the first set-up route in its `POOL_ORDER`, with the pool it is in; nothing when no pool names a set-up tool. */
export function homeRoute(tiers: ModelTiersConfig, tier: ModelTier, runners: string[]): (Route & { tier: ModelTier }) | undefined {
  for (const pool of POOL_ORDER[tier]) {
    const route = tierRoutes(tiers, pool, runners)[0];
    if (route) {
      return { ...route, tier: pool };
    }
  }
  return undefined;
}

/**
 * Whether an agent keeps to its own model and fallbacks instead of the tiers: when no tier has a pool, or the owner
 * pinned its model or fallbacks (and gave it no `tier:` of its own).
 */
export function usesTiers(tiers: ModelTiersConfig | undefined, agent: { tier?: ModelTier }, pinned: boolean): tiers is ModelTiersConfig {
  return !!tiers && (!!agent.tier || !pinned);
}

/** A tier's pool as routes, in order: each "Tool/model" on an AI tool that is set up, each once. */
export function tierRoutes(tiers: ModelTiersConfig, tier: ModelTier, runners: string[]): Route[] {
  const routes = tiers[tier].flatMap((entry): Route[] => {
    const runner = runners.find((name) => entry.startsWith(`${name}/`));
    return runner ? [{ runner, model: entry.slice(runner.length + 1).trim() || undefined }] : [];
  });
  return routes.filter((route, index) => routes.findIndex((other) => routeKey(other) === routeKey(route)) === index);
}

/** The agent the route picker is asked about: the pool, its first route as its own and the rest as its fallbacks. */
function poolAgent(name: string, routes: Route[], effort: string): RouteQuestion['agent'] {
  return { name, agent: routes[0].runner, model: routes[0].model, effort, fallbacks: routes.slice(1).map((route) => `${route.runner}/${route.model ?? ''}`) };
}

const TIER_NAME: Record<ModelTier, string> = { fast: 'Fast', standard: 'Standard', deep: 'Deep' };
const said = (route: Route) => `${route.runner} · ${route.model ?? "the tool's own choice"}`;

/** Options for the tier route pickers. `spill`: fall to the next pool in `POOL_ORDER` when a pool has no room. */
export interface TierRouteOptions {
  spill?: boolean;
}

/**
 * Where a new chat runs in a tier: the pool's first route with room (quota first), a different model family from
 * the builder for a check (`differFrom`) and from the first reviewer for a second opinion (`avoid`) when one in the
 * pool has room. Always an answer while the pool has a route that is set up; nothing for an empty pool. With
 * `spill`, the first pool in `POOL_ORDER` holding a set-up route with room is used; when none has room, the first
 * set-up route in that order is tried anyway.
 */
export function pickTierRoute(question: Omit<RouteQuestion, 'agent'> & { agentName: string }, tiers: ModelTiersConfig, chosen: { tier: ModelTier; why: string }, options: TierRouteOptions = {}): RoutePick | undefined {
  if (!options.spill) {
    return pickInPool(question, tiers, chosen.tier, tierRoutes(tiers, chosen.tier, question.runners), chosen);
  }
  const pool = spillPools(tiers, chosen.tier, question.runners).find((one) => one.routes.some((route) => hasRoom(question, route)));
  if (pool) {
    return pickInPool(question, tiers, pool.tier, pool.routes, chosen);
  }
  const home = homeRoute(tiers, chosen.tier, question.runners);
  if (!home) {
    return undefined;
  }
  const effort = tiers.effort[home.tier];
  return {
    runner: home.runner,
    model: home.model,
    effort,
    why: `Every pool is at its usage limit, so ${question.agentName} tries ${said(home)} from the ${TIER_NAME[home.tier]} tier anyway (${chosen.why}), at ${effort} effort.`,
    tag: 'every option is at its usage limit',
  };
}

/** The pick within one pool's routes; said as a spill when the pool is not the step's own tier. */
function pickInPool(question: Omit<RouteQuestion, 'agent'> & { agentName: string }, tiers: ModelTiersConfig, tier: ModelTier, routes: Route[], chosen: { tier: ModelTier; why: string }): RoutePick | undefined {
  if (!routes.length) {
    return undefined;
  }
  const effort = tiers.effort[tier];
  const { agentName, ...rest } = question;
  const pick = pickRoute({ ...rest, agent: poolAgent(agentName, routes, effort) });
  const on = pick ?? { runner: routes[0].runner, model: routes[0].model, why: '', tag: '' };
  const tierSaid = tier === chosen.tier
    ? `the ${TIER_NAME[tier]} tier (${chosen.why})`
    : `the ${TIER_NAME[tier]} tier, as the ${TIER_NAME[chosen.tier]} tier has no room (${chosen.why})`;
  return {
    runner: on.runner,
    model: on.model,
    effort,
    why: pick ? `${pick.why.replace(/\.$/, '')}, in ${tierSaid} at ${effort} effort.` : `${agentName} runs on ${said(on)} from ${tierSaid}, at ${effort} effort.`,
    tag: pick?.tag || (tier === chosen.tier ? `${TIER_NAME[tier]} tier` : `${TIER_NAME[chosen.tier]} tier full, on ${TIER_NAME[tier]}`),
  };
}

/**
 * Where a chat on a tier carries on after a usage limit cut it off: the next route with room in the pool it is on
 * (the step's own tier first, then fast, standard, deep: the first pool that holds the route it is on). Nothing when
 * the route is in no pool: the agent's own fallbacks decide. With `spill`, the pools are walked in `POOL_ORDER` from
 * the step's tier instead, each route once and never the one it is on or one already tried: the first route with
 * room wins, else the first of them is given with `room: false`; nothing when no route is left.
 */
export function nextTierRoute(question: Omit<RouteQuestion, 'agent'> & { agentName: string }, tiers: ModelTiersConfig, preferred: ModelTier, current: Route, tried: Route[] = [], options: TierRouteOptions = {}): ReturnType<typeof nextRoute> {
  if (options.spill) {
    return spillNext(question, tiers, preferred, current, tried);
  }
  const order: ModelTier[] = [preferred, ...(['fast', 'standard', 'deep'] as ModelTier[]).filter((tier) => tier !== preferred)];
  const tier = order.find((one) => tierRoutes(tiers, one, question.runners).some((route) => routeKey(route) === routeKey(current)));
  if (!tier) {
    return undefined;
  }
  const routes = tierRoutes(tiers, tier, question.runners);
  const effort = tiers.effort[tier];
  const { agentName, ...rest } = question;
  const next = nextRoute({ ...rest, agent: poolAgent(agentName, routes, effort) }, current, tried);
  return next && { ...next, effort };
}

function spillNext(question: Omit<RouteQuestion, 'agent'> & { agentName: string }, tiers: ModelTiersConfig, preferred: ModelTier, current: Route, tried: Route[]): ReturnType<typeof nextRoute> {
  const out = new Set([current, ...tried].map(routeKey));
  const left = spillPools(tiers, preferred, question.runners).flatMap((pool) => pool.routes.filter((route) => !out.has(routeKey(route))).map((route) => ({ route, tier: pool.tier })));
  const room = left.find((one) => hasRoom(question, one.route));
  const next = room ?? left[0];
  if (!next) {
    return undefined;
  }
  const { route, tier } = next;
  return {
    runner: route.runner,
    model: route.model,
    effort: tiers.effort[tier],
    sameTool: route.runner === current.runner,
    room: !!room,
    from: current,
    why: `${said(current)} ran out of usage, so ${question.agentName} carries on on ${said(route)} from the ${TIER_NAME[tier]} tier${room ? '' : ', though every pool is at its usage limit'}.`,
    tag: `${current.model ?? current.runner} ran out of usage`,
  };
}
