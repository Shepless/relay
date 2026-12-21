import type { RpcOutput } from '@relay-v3/contract';
import { compactTokens } from '../format-tokens';
import { modelVisualOf, niceAxisMax, type ModelGlyphShape } from './EditorialBarRow';
import { clockSpan, dollars, routeOf } from './format';

export type RankingRow = RpcOutput<'efficiency.report'>['rows'][number];
export type StepRoleFilter = 'all' | 'build' | 'review' | 'repair' | 'thinking';
export type RoutesCountMode = 'first_pass' | 'with_rework';
export type RoutesMeasure = 'cost' | 'time' | 'tokens';

/** Fewer dispatches than this folds behind the low-sample disclosure toggle. */
export const LOW_SAMPLE_BELOW = 3;

export const STEP_ROLE_ITEMS: readonly { readonly value: StepRoleFilter; readonly label: string }[] = [
  { value: 'all', label: 'All delivery' },
  { value: 'build', label: 'Build' },
  { value: 'review', label: 'Review' },
  { value: 'repair', label: 'Repair' },
  { value: 'thinking', label: 'Thinking' },
];

function matchesStepRole(row: RankingRow, role: StepRoleFilter): boolean {
  if (role === 'thinking') return row.workflowKind === 'thinking';
  if (row.workflowKind !== 'delivery') return false;
  // The initiating route already includes the repair. Show its executor only in the repair breakdown.
  if (row.stepType === 'repair') return role === 'repair';
  if (role === 'all') return true;
  const name = row.stepName.toLowerCase();
  if (role === 'build') return name.includes('build') || name.includes('code') || name === 'fix';
  return role === 'review' && (row.stepType === 'review' || name.includes('review'));
}

export function stepRoleCounts(rows: readonly RankingRow[]): Readonly<Record<StepRoleFilter, number>> {
  const counts: Record<StepRoleFilter, number> = { all: 0, build: 0, review: 0, repair: 0, thinking: 0 };
  for (const row of rows) {
    if (matchesStepRole(row, 'all')) counts.all += 1;
    if (matchesStepRole(row, 'build')) counts.build += 1;
    if (matchesStepRole(row, 'review')) counts.review += 1;
    if (matchesStepRole(row, 'repair')) counts.repair += 1;
    if (matchesStepRole(row, 'thinking')) counts.thinking += 1;
  }
  return counts;
}

export interface FrontierPoint {
  readonly key: string;
  readonly runner: string;
  readonly model: string;
  readonly shortLabel: string;
  readonly effort: string | null;
  readonly speed: string | null;
  readonly firstAttempts: number;
  readonly costSource: RankingRow['costSource'];
  readonly shape: ModelGlyphShape;
  readonly color: string;
  readonly firstPassCostUsd: number;
  readonly effectiveCostUsd: number;
  readonly reworkDeltaUsd: number;
  readonly firstPassRate: number;
  readonly finalPassRate: number;
}

export interface FrontierSummary {
  readonly points: readonly FrontierPoint[];
  readonly mean: {
    readonly firstPassCostUsd: number;
    readonly effectiveCostUsd: number;
    readonly firstPassRate: number;
    readonly finalPassRate: number;
  } | null;
}

/** Short human label for scatter plot annotations (e.g. `Astra`, `Neon`, `Fable`, `Opus`). */
function shortModelLabel(model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes('opus')) return 'Opus';
  if (lower.includes('sonnet')) return 'Sonnet';
  if (lower.includes('haiku')) return 'Haiku';
  if (lower.includes('fable')) return 'Fable';
  if (lower.includes('astra')) return 'Astra';
  if (lower.includes('neon')) return 'Neon';
  if (lower.includes('argon')) return 'Argon';
  if (lower.includes('flash')) return 'Flash';
  if (lower.includes('pro')) return 'Pro';
  const cleaned = model.replace(/-\d{8}$/, '').split(/[-_\s]+/).filter(Boolean);
  return cleaned.at(-1) ?? model;
}

/**
 * Aggregates filtered ranking rows by model route `(runner, model, effort, speed)` for the 2D Cost × Quality
 * frontier dumbbell plot and paired leaderboard. Only priced routes with measured first-pass rates are plotted.
 */
export function buildFrontier(rows: readonly RankingRow[], role: StepRoleFilter): FrontierSummary {
  const filtered = rows.filter((row) => matchesStepRole(row, role));
  const buckets = new Map<string, {
    runner: string;
    model: string;
    effort: string | null;
    speed: string | null;
    firstAttempts: number;
    reported: boolean;
    estimated: boolean;
    fpCostSum: number;
    effCostSum: number;
    fpRateSum: number;
    finalRateSum: number;
  }>();

  for (const row of filtered) {
    if (row.firstPassRate === null || row.effectiveCostUsd === null || row.firstAttemptCount === 0) continue;
    const key = routeOf(row);
    const weight = row.firstAttemptCount;
    const finalRate = row.finalPassRate ?? row.firstPassRate;
    const bucket = buckets.get(key) ?? {
      runner: row.runner,
      model: row.model,
      effort: row.effort,
      speed: row.speed,
      firstAttempts: 0,
      reported: false,
      estimated: false,
      fpCostSum: 0,
      effCostSum: 0,
      fpRateSum: 0,
      finalRateSum: 0,
    };
    bucket.firstAttempts += weight;
    bucket.reported = bucket.reported || row.costSource === 'reported' || row.costSource === 'mixed';
    bucket.estimated = bucket.estimated || row.costSource === 'estimated' || row.costSource === 'mixed';
    bucket.fpCostSum += row.firstAttemptCostUsd;
    bucket.effCostSum += row.effectiveCostUsd * weight;
    bucket.fpRateSum += row.firstPassRate * weight;
    bucket.finalRateSum += finalRate * weight;
    buckets.set(key, bucket);
  }

  const points: FrontierPoint[] = [...buckets.entries()]
    .map(([key, b]) => {
      const firstPassCostUsd = b.fpCostSum / b.firstAttempts;
      const effectiveCostUsd = Math.max(firstPassCostUsd, b.effCostSum / b.firstAttempts);
      const firstPassRate = b.fpRateSum / b.firstAttempts;
      const finalPassRate = Math.max(firstPassRate, b.finalRateSum / b.firstAttempts);
      const visual = modelVisualOf(b.runner, b.model);
      const costSource: RankingRow['costSource'] = b.reported && b.estimated ? 'mixed' : b.estimated ? 'estimated' : 'reported';
      return {
        key,
        runner: b.runner,
        model: b.model,
        shortLabel: shortModelLabel(b.model),
        effort: b.effort,
        speed: b.speed,
        firstAttempts: b.firstAttempts,
        costSource,
        shape: visual.shape,
        color: visual.color,
        firstPassCostUsd,
        effectiveCostUsd,
        reworkDeltaUsd: Math.max(0, effectiveCostUsd - firstPassCostUsd),
        firstPassRate,
        finalPassRate,
      };
    })
    .sort((a, b) => a.effectiveCostUsd - b.effectiveCostUsd || b.finalPassRate - a.finalPassRate || a.key.localeCompare(b.key));

  if (points.length === 0) return { points, mean: null };
  const totalWeight = points.reduce((sum, p) => sum + p.firstAttempts, 0);
  const mean = {
    firstPassCostUsd: points.reduce((sum, p) => sum + p.firstPassCostUsd * p.firstAttempts, 0) / totalWeight,
    effectiveCostUsd: points.reduce((sum, p) => sum + p.effectiveCostUsd * p.firstAttempts, 0) / totalWeight,
    firstPassRate: points.reduce((sum, p) => sum + p.firstPassRate * p.firstAttempts, 0) / totalWeight,
    finalPassRate: points.reduce((sum, p) => sum + p.finalPassRate * p.firstAttempts, 0) / totalWeight,
  };
  return { points, mean };
}

export interface FrontierDomain {
  readonly maxCost: number;
  readonly minRate: number;
  readonly maxRate: number;
  readonly xTicks: readonly number[];
  readonly yTicks: readonly number[];
}

export function computeFrontierDomain(points: readonly FrontierPoint[]): FrontierDomain {
  const rawMaxCost = points.reduce((max, p) => Math.max(max, p.effectiveCostUsd, p.firstPassCostUsd), 0);
  const maxCost = niceAxisMax(rawMaxCost > 0 ? rawMaxCost * 1.12 : 1);
  const rawMinRate = points.reduce((min, p) => Math.min(min, p.firstPassRate, p.finalPassRate), 1);
  const minRate = rawMinRate >= 0.4 ? Math.max(0, Math.floor((rawMinRate - 0.05) / 0.15) * 0.15) : 0;
  const maxRate = 1;
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => maxCost * f);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => minRate + (maxRate - minRate) * f);
  return { maxCost, minRate, maxRate, xTicks, yTicks };
}

export interface RouteBarItem {
  readonly key: string;
  readonly row: RankingRow;
  readonly shape: ModelGlyphShape;
  readonly color: string;
  readonly solidValue: number;
  readonly reworkValue: number;
  readonly totalValue: number;
  readonly totalCostUsd: number;
  readonly totalActiveMs: number;
  readonly totalTokens: number;
  readonly estimated: boolean;
}

export interface RoutesTableData {
  readonly primary: readonly RouteBarItem[];
  readonly lowSample: readonly RouteBarItem[];
  readonly axisMax: number;
  readonly ticks: readonly string[];
  readonly totalDispatches: number;
  readonly totalCostUsd: number;
}

function routeMeasures(row: RankingRow, mode: RoutesCountMode) {
  const split = (solid: number, extra: number) => {
    const rework = mode === 'with_rework' ? extra : 0;
    return { solid, rework, total: solid + rework };
  };
  return {
    cost: split(row.firstAttemptCostUsd, row.reworkCostUsd),
    time: split(row.firstAttemptActiveMs, row.reworkActiveMs),
    tokens: split(row.firstAttemptTokens, row.reworkTokens),
  };
}

function formatTick(value: number, measure: RoutesMeasure): string {
  if (measure === 'time') return value === 0 ? '0' : clockSpan(value);
  if (measure === 'tokens') return value === 0 ? '0' : compactTokens(value);
  return value === 0 ? '$0' : dollars(value).replace(/\.00$/, '');
}

/** Shapes route rows for the fused solid + `////` hatched Routes bar-table with `< 3`-dispatch folding. */
export function buildRoutesTable(
  rows: readonly RankingRow[],
  role: StepRoleFilter,
  mode: RoutesCountMode,
  measure: RoutesMeasure,
): RoutesTableData {
  const filtered = rows.filter((row) => matchesStepRole(row, role));
  const items: RouteBarItem[] = filtered
    .map((row) => {
      const measures = routeMeasures(row, mode);
      const { solid, rework, total } = measures[measure];
      const visual = modelVisualOf(row.runner, row.model);
      return {
        key: `${row.workflowSlug}:${row.stepName}:${row.stepType}:${routeOf(row)}`,
        row,
        shape: visual.shape,
        color: visual.color,
        solidValue: solid,
        reworkValue: rework,
        totalValue: total,
        totalCostUsd: measures.cost.total,
        totalActiveMs: measures.time.total,
        totalTokens: measures.tokens.total,
        estimated: row.costSource === 'estimated' || row.costSource === 'mixed',
      };
    })
    .sort((a, b) => b.totalValue - a.totalValue || b.row.dispatches - a.row.dispatches || a.key.localeCompare(b.key));

  const primary = items.filter((item) => item.row.dispatches >= LOW_SAMPLE_BELOW);
  const lowSample = items.filter((item) => item.row.dispatches < LOW_SAMPLE_BELOW);
  const maxPool = primary.length > 0 ? primary : items;
  const rawMax = maxPool.reduce((max, item) => Math.max(max, item.totalValue), 0);
  const axisMax = niceAxisMax(rawMax > 0 ? rawMax : 1);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => formatTick(axisMax * f, measure));
  const totalDispatches = filtered.reduce((sum, row) => sum + row.dispatches, 0);
  const totalCostUsd = items.reduce((sum, item) => sum + item.totalCostUsd, 0);
  return { primary, lowSample, axisMax, ticks, totalDispatches, totalCostUsd };
}
