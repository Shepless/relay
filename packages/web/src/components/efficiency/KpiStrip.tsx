import type { RpcOutput } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { Card } from '../../ui/card';
import { Skeleton } from '../../ui/skeleton';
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

function Kpi({ label, value, note }: { readonly label: string; readonly value: ReactNode; readonly note: ReactNode }) {
  return (
    <Card className="min-w-0 gap-1 px-4 py-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="truncate text-xl font-semibold tabular-nums">{value}</p>
      <p className="flex min-h-5 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">{note}</p>
    </Card>
  );
}

/** The four headline figures of the report: spend, delivery time, first-pass rate and prompt-cache hit rate. */
export function KpiStrip({ report }: { readonly report: Pick<Report, 'releases' | 'spend' | 'cacheByModel'> }) {
  const { releases, spend } = report;
  const avg = weightedMean(releases, (r) => r.avgDeliveryMs, (r) => r.measuredSliceCount);
  const median = medianOf(releases.map((r) => r.medianDeliveryMs));
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Kpi label="Total spend" value={costText(spend.totalCostUsd, spend.costSource)} note={<>
        <CostSourceBadge source={spend.costSource} />
        {spend.uncostedTurns > 0 && <span>{`${spend.uncostedTurns} turns without cost data`}</span>}
      </>} />
      <Kpi label="Delivery time" value={span(avg)} note={`Median ${span(median)}`} />
      <Kpi label="First-pass rate" value={percent(weightedMean(releases, (r) => r.firstPassRate, (r) => r.sliceCount))} note="Slices that passed first time" />
      <Kpi label="Cache hit rate" value={percent(cacheHitRate(report.cacheByModel))} note="Prompt tokens served from cache" />
    </div>
  );
}

/** The strip's outline while the report is read: the same grid and cards, so nothing jumps when the figures arrive. */
export function KpiStripSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {[0, 1, 2, 3].map((index) => (
        <Card key={index} className="min-w-0 gap-1 px-4 py-3">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-7 w-24" />
          <Skeleton className="h-4 w-32" />
        </Card>
      ))}
    </div>
  );
}
