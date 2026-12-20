import type { ChartSpec, RpcOutput } from '@relay-v3/contract';
import { useState } from 'react';
import { cn } from '../../ui/cn';
import { ChartPanel } from '../ChartBlock';
import { Icon } from '../relay/Icon';
import { FlatGroup, FlatList, FlatListRow, pressable } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { CostSourceBadge, costText, NO_COST } from './CostSourceBadge';
import { percent } from './format';
import { ReportNote } from './ReportNote';

type Report = RpcOutput<'efficiency.report'>;
type Release = Report['releases'][number];
type Metric = 'delivery' | 'cost' | 'firstPass';

const METRICS: readonly { readonly value: Metric; readonly label: string }[] = [
  { value: 'delivery', label: 'Time' },
  { value: 'cost', label: 'Cost' },
  { value: 'firstPass', label: 'First pass' },
];
const MINUTE_MS = 60_000;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const nameOf = (release: Release): string => release.version ?? release.milestoneCode ?? release.title;
const dayOf = (release: Release): string => new Date(release.releasedAt ?? release.createdAt).toISOString().slice(0, 10);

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

function ReleaseRow({ release, onSelect }: { readonly release: Release; readonly onSelect: (releaseId: string) => void }) {
  const shipped = release.state === 'released';
  const day = dayOf(release);
  const cost = costText(release.totalCostUsd, release.costSource);
  const slices = `${release.sliceCount} ${release.sliceCount === 1 ? 'slice' : 'slices'}`;
  const rework = `${percent(release.reworkRate)} rework`;
  return (
    <FlatListRow className="before:left-15 md:before:left-14">
      <div
        {...pressable(() => onSelect(release.releaseId))}
        className="touch-row flex min-h-14 min-w-0 cursor-pointer items-center gap-3 px-4 py-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary max-md:active:bg-foreground/12 md:min-h-11 md:rounded-md md:px-3 md:py-1.5"
      >
        <span className={cn('grid size-8 shrink-0 place-items-center rounded-md border border-edge bg-secondary', shipped ? 'text-released' : 'text-muted-foreground')}>
          <Icon name={shipped ? 'rocket' : 'package'} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px] font-medium">
            {release.version !== null && <span className="shrink-0 font-mono text-xs font-medium">{release.version}</span>}
            <span className="min-w-0 truncate">{release.version === null ? nameOf(release) : release.title}</span>
            {release.version !== null && release.milestoneCode !== null && <span className="shrink-0 text-xs font-normal text-muted-foreground max-md:hidden">{release.milestoneCode}</span>}
          </span>
          <span className="truncate text-xs leading-[18px] text-muted-foreground tabular-nums md:hidden">{`${day} · ${slices} · ${cost} · ${rework}`}</span>
        </span>
        <span className="hidden shrink-0 items-center gap-4 text-xs leading-[18px] text-muted-foreground tabular-nums md:flex">
          <span>{day}</span>
          <span>{slices}</span>
          <span className="inline-flex items-center gap-1.5">
            <span className={release.costSource === 'unknown' ? undefined : 'text-foreground'}>{cost}</span>
            <CostSourceBadge source={release.costSource} focusable={false} />
          </span>
          <span>{rework}</span>
        </span>
        <Icon name="chevron-right" className="shrink-0 text-muted-foreground" />
      </div>
    </FlatListRow>
  );
}

/**
 * The release-over-release view of the efficiency report: one chart of how releases trend on a chosen metric, and the
 * releases themselves. Choosing a release (its row or its point on the chart) calls `onSelectRelease`.
 */
export function ReleaseTrendsSection({ report, onSelectRelease }: { readonly report: Pick<Report, 'releases'>; readonly onSelectRelease: (releaseId: string) => void }) {
  const [metric, setMetric] = useState<Metric>('delivery');
  // the same order the dates shown read in (and the store's timeline index), with the id breaking ties
  const oldestFirst = [...report.releases].sort((a, b) => (a.releasedAt ?? a.createdAt) - (b.releasedAt ?? b.createdAt) || a.releaseId.localeCompare(b.releaseId));
  const drawn = seriesOf(metric, oldestFirst);
  if (report.releases.length === 0) {
    return (
      <FlatGroup label="Releases" count={0} className="max-md:-mx-4">
        <ReportNote>No releases yet: trends appear once a release ships.</ReportNote>
      </FlatGroup>
    );
  }
  const picker = (
    <div className="flex px-4 py-2.5">
      <SegmentedControl size="sm" aria-label="Release metric" items={METRICS} value={metric} onValueChange={(next) => setMetric(METRICS.find((each) => each.value === next)?.value ?? metric)} />
    </div>
  );
  return (
    <>
      {drawn === null ? (
        <FlatGroup label="Trends" className="max-md:-mx-4">{picker}<ReportNote>{metric === 'cost' ? `${NO_COST} for these releases.` : 'No release has this measure yet.'}</ReportNote></FlatGroup>
      ) : (
        <ChartPanel spec={drawn.spec} toolbar={picker} onSelect={(index) => { const release = drawn.shown[index]; if (release !== undefined) onSelectRelease(release.releaseId); }} />
      )}
      {drawn !== null && drawn.shown.length < report.releases.length && <p className="small -mt-2 text-muted-foreground">{`${report.releases.length - drawn.shown.length} releases without this measure are left out.`}</p>}
      <FlatGroup label="Releases" count={report.releases.length} className="max-md:-mx-4">
        <FlatList aria-label="Releases">
          {[...oldestFirst].reverse().map((release) => <ReleaseRow key={release.releaseId} release={release} onSelect={onSelectRelease} />)}
        </FlatList>
      </FlatGroup>
    </>
  );
}
