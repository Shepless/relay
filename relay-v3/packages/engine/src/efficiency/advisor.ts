// The Efficiency Advisor behind `efficiency_suggestions`: fixed rules over the rollups, no model call, so the same
// history always gives the same suggestions in the same order.
import type { StepRanking, StepTime } from './rollups';

/** Fewest dispatches a route needs before a rule judges it. */
const MIN_DISPATCHES = 3;
/** Below this share of prompt tokens read from cache, a route is re-sending its context each turn. */
const CACHE_BLEED_BELOW = 0.3;
/** A cheaper route within this many points of first-pass rate is as good. */
const PASS_RATE_TOLERANCE = 0.05;
/** A route is over-provisioned when an as-good one costs at most this share of it per dispatch. */
const CHEAPER_SHARE = 0.6;
/** How many of the slowest steps are named as bottlenecks. */
const TOP_BOTTLENECKS = 3;

type SuggestionKind = 'cache_bleed' | 'over_provisioned' | 'false_economy' | 'bottleneck';

interface Suggestion {
  readonly kind: SuggestionKind;
  readonly workflowSlug: string;
  readonly stepName: string;
  /** The route the suggestion is about (`runner/model@effort:speed`); null for a step-wide bottleneck. */
  readonly route: string | null;
  /** The route to use instead, when there is one. */
  readonly instead: string | null;
  readonly detail: string;
}

const routeOf = (row: StepRanking): string =>
  `${row.runner}/${row.model}${row.effort ? `@${row.effort}` : ''}${row.speed ? `:${row.speed}` : ''}`;
const percent = (rate: number): string => `${Math.round(rate * 100)}%`;
const usd = (amount: number): string => `$${amount.toFixed(2)}`;
const judged = (row: StepRanking): boolean => row.dispatches >= MIN_DISPATCHES;

/** Expected cost of one first-pass success: a dispatch's average cost over the share of first attempts that passed. */
const costPerPass = (row: StepRanking): number =>
  (row.firstPassRate !== null && row.firstPassRate > 0 ? row.avgCostUsd / row.firstPassRate : Infinity);

/** Ranking rows grouped by workflow step, in the order the rows came. */
function byStep(rows: readonly StepRanking[]): StepRanking[][] {
  const groups = new Map<string, StepRanking[]>();
  for (const row of rows) {
    const key = `${row.workflowSlug}\u0000${row.stepName}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

function cacheBleed(rows: readonly StepRanking[]): Suggestion[] {
  return rows
    .filter((row) => judged(row) && row.cacheHitRate !== null && row.cacheHitRate < CACHE_BLEED_BELOW)
    .map((row) => ({
      kind: 'cache_bleed', workflowSlug: row.workflowSlug, stepName: row.stepName, route: routeOf(row), instead: null,
      detail: `Only ${percent(row.cacheHitRate ?? 0)} of prompt tokens came from cache: the prompt head is changing between turns`,
    }));
}

/**
 * The cheapest judged route on the step that passes first time about as often as `row` for at most 60% of its cost,
 * and is no dearer per first-pass success (so it never contradicts `falseEconomy`). A free route is never over-provisioned.
 */
function asGoodAndCheaper(row: StepRanking, step: readonly StepRanking[]): StepRanking | undefined {
  const rate = row.firstPassRate;
  if (rate === null || row.avgCostUsd <= 0) return undefined;
  return step
    .filter((other) => other !== row && judged(other) && other.firstPassRate !== null
      && other.firstPassRate >= rate - PASS_RATE_TOLERANCE && other.avgCostUsd <= row.avgCostUsd * CHEAPER_SHARE
      && costPerPass(other) <= costPerPass(row))
    .reduce<StepRanking | undefined>((best, other) => (!best || other.avgCostUsd < best.avgCostUsd ? other : best), undefined);
}

function overProvisioned(steps: readonly StepRanking[][]): Suggestion[] {
  return steps.flatMap((step) => step.filter(judged).flatMap((row): Suggestion[] => {
    const cheaper = asGoodAndCheaper(row, step);
    if (!cheaper) return [];
    const saving = (row.avgCostUsd - cheaper.avgCostUsd) * row.dispatches;
    return [{
      kind: 'over_provisioned', workflowSlug: row.workflowSlug, stepName: row.stepName, route: routeOf(row), instead: routeOf(cheaper),
      detail: `${routeOf(cheaper)} passes first time as often for ${usd(cheaper.avgCostUsd)} a dispatch against ${usd(row.avgCostUsd)}: about ${usd(saving)} saved over this window`,
    }];
  }));
}

/** A route that is cheaper per dispatch than another on the step, yet dearer per first-pass success: its retries eat the saving. */
function falseEconomy(steps: readonly StepRanking[][]): Suggestion[] {
  const rated = (row: StepRanking): boolean => judged(row) && row.firstPassRate !== null;
  return steps.flatMap((step) => step.filter(rated).flatMap((row): Suggestion[] => {
    const better = step
      .filter((other) => other !== row && rated(other) && other.avgCostUsd > row.avgCostUsd && costPerPass(other) < costPerPass(row))
      .sort((a, b) => costPerPass(a) - costPerPass(b))[0];
    if (!better) return [];
    const perPass = Number.isFinite(costPerPass(row)) ? usd(costPerPass(row)) : 'never passed first time';
    return [{
      kind: 'false_economy', workflowSlug: row.workflowSlug, stepName: row.stepName, route: routeOf(row), instead: routeOf(better),
      detail: `Cheaper a dispatch (${usd(row.avgCostUsd)} against ${usd(better.avgCostUsd)}) but dearer a first-pass success (${perPass} against ${usd(costPerPass(better))}): its retries cost more than they save`,
    }];
  }));
}

const spent = (step: StepTime): number => step.activeMs + step.waitMs + step.heldMs;
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The steps that took the most time, slowest first (ties by workflow, then step); a step that took none is never one. */
function bottlenecks(steps: readonly StepTime[]): Suggestion[] {
  const total = steps.reduce((sum, step) => sum + spent(step), 0);
  const slowest = steps
    .filter((step) => spent(step) > 0)
    .sort((a, b) => spent(b) - spent(a) || compareText(a.workflowSlug, b.workflowSlug) || compareText(a.stepName, b.stepName))
    .slice(0, TOP_BOTTLENECKS);
  return slowest.map((step) => ({
    kind: 'bottleneck', workflowSlug: step.workflowSlug, stepName: step.stepName, route: null, instead: null,
    detail: `${percent(spent(step) / total)} of all step time (active ${Math.round(step.activeMs / 1000)}s, waiting ${Math.round(step.waitMs / 1000)}s, held ${Math.round(step.heldMs / 1000)}s)`,
  }));
}

/**
 * Suggestions from `rankings` (as `EfficiencyStore.stepRankings` orders them) and `steps` (in any order): cache bleed,
 * over-provisioned routes, false-economy routes, then the top bottlenecks.
 */
export function adviseEfficiency(rankings: readonly StepRanking[], steps: readonly StepTime[]): Suggestion[] {
  const grouped = byStep(rankings);
  return [...cacheBleed(rankings), ...overProvisioned(grouped), ...falseEconomy(grouped), ...bottlenecks(steps)];
}
