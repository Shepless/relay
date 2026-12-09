import type { ChartSpec, RpcOutput } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { ButtonGroup } from '../../ui/button-group';
import { Card } from '../../ui/card';
import { Chart } from '../ChartBlock';
import { CostSourceBadge, costText, NO_COST } from './CostSourceBadge';
import { percent, span } from './format';

type Report = RpcOutput<'efficiency.report'>;
type Release = Report['releases'][number];
type Metric = 'delivery' | 'cost' | 'firstPass';

const METRICS: readonly { readonly value: Metric; readonly label: string }[] = [
  { value: 'delivery', label: 'Delivery time' },
  { value: 'cost', label: 'Cost / slice' },
  { value: 'firstPass', label: 'First-pass %' },
];
const MINUTE_MS = 60_000;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const nameOf = (release: Release): string => release.version ?? release.milestoneCode ?? release.title;
const dayOf = (release: Release): string => new Date(release.releasedAt ?? release.createdAt).toISOString().slice(0, 10);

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

/** What one metric draws for the releases that have it (oldest first, so time reads left to right), or null when none does. */
function seriesOf(metric: Metric, releases: readonly Release[]): { readonly shown: Release[]; readonly spec: ChartSpec } | null {
  const has: Record<Metric, (r: Release) => boolean> = {
    delivery: (r) => r.avgDeliveryMs !== null && r.medianDeliveryMs !== null,
    cost: (r) => r.costPerSliceUsd !== null && r.costedSliceCount > 0,
    firstPass: (r) => r.firstPassRate !== null,
  };
  const shown = releases.filter(has[metric]);
  if (shown.length === 0) return null;
  const x = shown.map(nameOf);
  const each = (pick: (r: Release) => number) => shown.map(pick);
  if (metric === 'delivery') {
    return { shown, spec: { type: 'line', title: 'Delivery time per slice', unit: 'min', x, series: [
      { name: 'Median', values: each((r) => round2((r.medianDeliveryMs ?? 0) / MINUTE_MS)) },
      { name: 'Average', values: each((r) => round2((r.avgDeliveryMs ?? 0) / MINUTE_MS)) },
    ] } };
  }
  if (metric === 'cost') {
    const perSlice = (pick: (r: Release) => number) => each((r) => round2(pick(r) / Math.max(1, r.costedSliceCount)));
    return { shown, spec: { type: 'stacked-bar', title: 'Cost per slice', unit: 'USD', x, series: [
      { name: 'Reported', values: perSlice((r) => r.reportedCostUsd) },
      { name: 'Estimated', values: perSlice((r) => r.estimatedCostUsd) },
    ] } };
  }
  return { shown, spec: { type: 'line', title: 'First-pass rate', unit: '%', x, series: [{ name: 'First pass', values: each((r) => Math.round((r.firstPassRate ?? 0) * 100)) }] } };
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

function KpiStrip({ report }: { readonly report: Pick<Report, 'releases' | 'spend' | 'cacheByModel'> }) {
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

function ReleaseRow({ release, onSelect }: { readonly release: Release; readonly onSelect: (releaseId: string) => void }) {
  return (
    <li>
      <button type="button" onClick={() => onSelect(release.releaseId)} className="grid w-full grid-cols-[1fr_auto] items-center gap-x-3 gap-y-0.5 px-3.5 py-2.5 text-left text-sm outline-none hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:grid-cols-[minmax(0,2fr)_6rem_4rem_minmax(0,9rem)_4rem] sm:px-5">
        <span className="min-w-0 truncate font-medium">{nameOf(release)}{release.version !== null && release.milestoneCode !== null && <span className="ml-2 font-normal text-muted-foreground">{release.milestoneCode}</span>}</span>
        <span className="text-xs text-muted-foreground sm:text-sm">{dayOf(release)}</span>
        <span className="text-xs tabular-nums text-muted-foreground sm:text-sm">{`${release.sliceCount} slices`}</span>
        <span className="flex flex-wrap items-center gap-1.5 text-xs sm:text-sm">
          <span className={release.costSource === 'unknown' ? 'text-muted-foreground' : 'tabular-nums'}>{costText(release.totalCostUsd, release.costSource)}</span>
          <CostSourceBadge source={release.costSource} focusable={false} />
        </span>
        <span className="text-xs tabular-nums text-muted-foreground sm:text-right sm:text-sm">{`${percent(release.reworkRate)} rework`}</span>
      </button>
    </li>
  );
}

/**
 * The release-over-release view of the efficiency report: four headline figures, one chart of how releases trend on a
 * chosen metric, and the releases themselves. Choosing a release (its row or its point on the chart) calls `onSelectRelease`.
 */
export function ReleaseTrendsSection({ report, onSelectRelease }: { readonly report: Pick<Report, 'releases' | 'spend' | 'cacheByModel'>; readonly onSelectRelease: (releaseId: string) => void }) {
  const [metric, setMetric] = useState<Metric>('delivery');
  // the same order the dates shown read in (and the store's timeline index), with the id breaking ties
  const oldestFirst = [...report.releases].sort((a, b) => (a.releasedAt ?? a.createdAt) - (b.releasedAt ?? b.createdAt) || a.releaseId.localeCompare(b.releaseId));
  const drawn = seriesOf(metric, oldestFirst);
  return (
    <section aria-label="Release trends" className="flex flex-col gap-3">
      <KpiStrip report={report} />
      <Card role="region" aria-label="Releases" className="gap-0 overflow-hidden py-0">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 sm:px-5">
          <h2 className="text-sm font-semibold">Releases</h2>
          <ButtonGroup label="Release metric" options={METRICS} value={metric} onChange={setMetric} />
        </div>
        {report.releases.length === 0 ? (
          <p className="border-t px-3.5 py-3 text-sm text-muted-foreground sm:px-5">No releases yet: trends appear once a release ships.</p>
        ) : (
          <>
            <div className="border-t p-3 sm:px-5">
              {drawn === null
                ? <p className="text-sm text-muted-foreground">{metric === 'cost' ? `${NO_COST} for these releases.` : 'No release has this measure yet.'}</p>
                : <Chart spec={drawn.spec} onSelect={(index) => { const release = drawn.shown[index]; if (release !== undefined) onSelectRelease(release.releaseId); }} />}
              {drawn !== null && drawn.shown.length < report.releases.length && <p className="pt-2 text-xs text-muted-foreground">{`${report.releases.length - drawn.shown.length} releases without this measure are left out.`}</p>}
            </div>
            <ul aria-label="Releases, newest first" className="divide-y border-t">
              {[...oldestFirst].reverse().map((release) => <ReleaseRow key={release.releaseId} release={release} onSelect={onSelectRelease} />)}
            </ul>
          </>
        )}
      </Card>
    </section>
  );
}
