import type { RpcOutput } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Skeleton } from '../relay/Extras';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { percent, span } from './format';

type Report = RpcOutput<'efficiency.report'>;
type Release = Report['releases'][number];

/** The mean of `value` over the releases that have one, each weighted by the slices behind it (`weightOf`); null when none does. */
function weightedMean(releases: readonly Release[], value: (release: Release) => number | null, weightOf: (release: Release) => number): number | null {
  let total = 0;
  let weight = 0;
  for (const release of releases) {
    const v = value(release);
    const w = weightOf(release);
    if (v === null || w === 0) continue;
    total += v * w;
    weight += w;
  }
  return weight === 0 ? null : total / weight;
}

/** The middle of the releases' own medians (an approximation of the median over every slice, which the report does not carry). */
function medianOf(values: readonly (number | null)[]): number | null {
  const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : (((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

/** Prompt-cache hit rate over every model that reported its cache, weighted by the prompt tokens behind each. */
function cacheHitRate(models: Report['cacheByModel']): number | null {
  let hits = 0;
  let prompt = 0;
  for (const model of models) {
    if (model.cacheHitRate === null) continue;
    const tokens = model.inputTokens + model.cacheReadTokens + model.cacheWriteTokens;
    hits += model.cacheHitRate * tokens;
    prompt += tokens;
  }
  return prompt === 0 ? null : hits / prompt;
}

const LABELS = ['Total spend', 'Delivery time', 'First-pass rate', 'Cache hit rate'] as const;
const KPI_GRID = 'grid shrink-0 grid-cols-2 overflow-hidden rounded-lg border border-edge bg-card tabular-nums md:grid-cols-4';
const CELL_DIVIDER = [
  '',
  'border-l border-hairline',
  'border-t border-hairline md:border-t-0 md:border-l',
  'border-t border-l border-hairline md:border-t-0',
] as const;

function KpiCell({ index, label, value, sub }: { readonly index: 0 | 1 | 2 | 3; readonly label: string; readonly value: ReactNode; readonly sub: ReactNode }) {
  return (
    <div className={cn('flex min-h-28 min-w-0 flex-col gap-0.5 p-3 md:min-h-26 md:px-4 md:py-3.5', CELL_DIVIDER[index])}>
      <span className="text-xs leading-[18px] text-muted-foreground">{label}</span>
      <span className="wrap-anywhere text-lg leading-[26px] font-semibold tracking-[-0.025em] text-foreground tabular-nums md:text-[20px] md:leading-7">{value}</span>
      <span className="caption flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-[18px] text-muted-foreground tabular-nums">{sub}</span>
    </div>
  );
}

/** The four headline figures of the report: spend, delivery time, first-pass rate and prompt-cache hit rate. */
export function KpiStrip({ report }: { readonly report: Pick<Report, 'releases' | 'spend' | 'cacheByModel'> }) {
  const { releases, spend } = report;
  const avg = weightedMean(releases, (r) => r.avgDeliveryMs, (r) => r.measuredSliceCount);
  const median = medianOf(releases.map((r) => r.medianDeliveryMs));
  return (
    <div className={KPI_GRID}>
      <KpiCell index={0} label={LABELS[0]} value={costText(spend.totalCostUsd, spend.costSource)} sub={
        <>
          <CostSourceBadge source={spend.costSource} />
          {spend.uncostedTurns > 0 && <span>{`${spend.uncostedTurns} turns without cost data`}</span>}
        </>
      } />
      <KpiCell index={1} label={LABELS[1]} value={span(avg)} sub={`Median ${span(median)}`} />
      <KpiCell index={2} label={LABELS[2]} value={percent(weightedMean(releases, (r) => r.firstPassRate, (r) => r.sliceCount))} sub="Slices that passed first time" />
      <KpiCell index={3} label={LABELS[3]} value={percent(cacheHitRate(report.cacheByModel))} sub="Prompt tokens served from cache" />
    </div>
  );
}

/** The strip's outline while the report is read: the same grid and cells, so nothing jumps when the figures arrive. */
export function KpiStripSkeleton() {
  return (
    <div className={KPI_GRID}>
      {LABELS.map((label, index) => (
        <KpiCell
          key={label}
          index={index as 0 | 1 | 2 | 3}
          label={label}
          value={<Skeleton className="h-6.5 w-24 md:h-7" />}
          sub={<Skeleton className="h-4 w-32 max-w-full" />}
        />
      ))}
    </div>
  );
}
