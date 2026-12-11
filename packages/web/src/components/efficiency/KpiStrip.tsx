import type { RpcOutput } from '@relay-v3/contract';
import { Stat, StatGrid, Skeleton } from '../relay/Extras';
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

/** The four headline figures of the report: spend, delivery time, first-pass rate and prompt-cache hit rate. */
export function KpiStrip({ report }: { readonly report: Pick<Report, 'releases' | 'spend' | 'cacheByModel'> }) {
  const { releases, spend } = report;
  const avg = weightedMean(releases, (r) => r.avgDeliveryMs, (r) => r.measuredSliceCount);
  const median = medianOf(releases.map((r) => r.medianDeliveryMs));
  return (
    <StatGrid framed>
      <Stat size="lg" label={LABELS[0]} value={costText(spend.totalCostUsd, spend.costSource)} sub={<span className="inline-flex flex-wrap items-center gap-1.5">
        <CostSourceBadge source={spend.costSource} />
        {spend.uncostedTurns > 0 && <span>{`${spend.uncostedTurns} turns without cost data`}</span>}
      </span>} />
      <Stat size="lg" label={LABELS[1]} value={span(avg)} sub={`Median ${span(median)}`} />
      <Stat size="lg" label={LABELS[2]} value={percent(weightedMean(releases, (r) => r.firstPassRate, (r) => r.sliceCount))} sub="Slices that passed first time" />
      <Stat size="lg" label={LABELS[3]} value={percent(cacheHitRate(report.cacheByModel))} sub="Prompt tokens served from cache" />
    </StatGrid>
  );
}

/** The strip's outline while the report is read: the same grid and cells, so nothing jumps when the figures arrive. */
export function KpiStripSkeleton() {
  return (
    <StatGrid framed>
      {LABELS.map((label) => (
        <Stat key={label} size="lg" label={label} value={<Skeleton className="h-7 w-24" />} sub={<Skeleton className="h-4 w-32" />} />
      ))}
    </StatGrid>
  );
}
