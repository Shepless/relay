import type { ModelTier, ModelTiersConfig } from '../shared/settings';
import { routeKey, type Route } from './ModelRouting';
import { nextRoute, pickRoute, type RoutePick, type RouteQuestion } from './RoutePick';

/**
 * The global model tiers (`relay.modelTiers`): which tier a step of the work runs on, fixed by the step and the agent,
 * and where in that tier's ordered pool it runs (quota first, then a different model family from the builder for a
 * check). Pure and deterministic: no retries and no escalation loops; one answer for one question.
 */

/** The roles that always think hard: the agent in charge (Lead), Architect and Security. */
export const DEEP_ROLES = ['Architect', 'Security'];

/** What a step is, as far as its tier goes. */
export interface TierStep {
  agent: { name: string; tier?: ModelTier; isDefault?: boolean };
  /** The size of the check it is part of, for a reviewer. */
  review?: 'small' | 'normal' | 'ui' | 'risky';
  /** The review round (1 = the first check, 2+ = re-checking earlier findings). */
  round?: number;
  /** What a builder's turn is: a build, or the small fixes a check approved the work with (`fix`, always Fast). */
  step?: 'build' | 'fix';
}

/**
 * THE rule for which tier a step runs on. The small fixes an "approve_with_fixes" leaves (`step: 'fix'`) and a Round 2+
 * re-check run Fast; a Risky check runs Deep; then the agent's own `tier:`; then Lead, Architect and Security run Deep;
 * a Small check runs Fast; everything else (builds, Round 1 Normal and UI checks) Standard. (An agent pinned to its own
 * model is not asked: `usesTiers`.)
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
  if (step.agent.tier) {
    return { tier: step.agent.tier, why: `${step.agent.name}'s own tier` };
  }
  if (step.agent.isDefault || DEEP_ROLES.includes(step.agent.name)) {
    return { tier: 'deep', why: `${step.agent.name}'s role` };
  }
  if (step.review === 'small') {
    return { tier: 'fast', why: 'a quick evidence check' };
  }
  return { tier: 'standard', why: step.review ? 'a round 1 check' : 'a normal build' };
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

/**
 * Where a new chat runs in a tier: the pool's first route with room (quota first), a different model family from
 * the builder for a check (`differFrom`) and from the first reviewer for a second opinion (`avoid`) when one in the
 * pool has room. Always an answer while the pool has a route that is set up; nothing for an empty pool.
 */
export function pickTierRoute(question: Omit<RouteQuestion, 'agent'> & { agentName: string }, tiers: ModelTiersConfig, chosen: { tier: ModelTier; why: string }): RoutePick | undefined {
  const routes = tierRoutes(tiers, chosen.tier, question.runners);
  if (!routes.length) {
    return undefined;
  }
  const effort = tiers.effort[chosen.tier];
  const { agentName, ...rest } = question;
  const pick = pickRoute({ ...rest, agent: poolAgent(agentName, routes, effort) });
  const on = pick ?? { runner: routes[0].runner, model: routes[0].model, why: '', tag: '' };
  const tierSaid = `the ${TIER_NAME[chosen.tier]} tier (${chosen.why})`;
  return {
    runner: on.runner,
    model: on.model,
    effort,
    why: pick ? `${pick.why.replace(/\.$/, '')}, in ${tierSaid} at ${effort} effort.` : `${agentName} runs on ${said(on)} from ${tierSaid}, at ${effort} effort.`,
    tag: pick?.tag || `${TIER_NAME[chosen.tier]} tier`,
  };
}

/**
 * Where a chat on a tier carries on after a usage limit cut it off: the next route with room in the pool it is on
 * (the step's own tier first, then fast, standard, deep: the first pool that holds the route it is on). Nothing when
 * the route is in no pool: the agent's own fallbacks decide.
 */
export function nextTierRoute(question: Omit<RouteQuestion, 'agent'> & { agentName: string }, tiers: ModelTiersConfig, preferred: ModelTier, current: Route, tried: Route[] = []): ReturnType<typeof nextRoute> {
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
