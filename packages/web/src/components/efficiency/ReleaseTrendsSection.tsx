import type { RpcOutput } from '@relay-v3/contract';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { EditorialBar, EditorialBarHeader, hatchStyle, niceAxisMax, type BarSegment } from './EditorialBarRow';
import { clockSpan, DASH, dollars, percent } from './format';

type Report = RpcOutput<'efficiency.report'>;
type Release = Report['releases'][number];

const RELEASES_GRID = 'sm:grid-cols-[minmax(0,190px)_minmax(120px,1fr)_72px_72px_66px_80px_20px]';

const nameOf = (release: Release): string => release.version ?? release.milestoneCode ?? release.title;

const formatMoney = (usd: number | null, source: Release['costSource']): string => {
  if (usd === null || source === 'unknown') return DASH;
  const formatted = dollars(usd);
  return source === 'estimated' || source === 'mixed' ? `~${formatted}` : formatted;
};

function releaseSegments(release: Release, axisMax: number): { readonly segments: readonly BarSegment[]; readonly label: string } {
  const perSlice = release.costPerSliceUsd;
  if (perSlice === null || release.costSource === 'unknown' || perSlice <= 0 || axisMax <= 0) {
    return { segments: [], label: 'No cost data' };
  }
  const reworkShare = Math.max(0, Math.min(1, release.reworkRate ?? 0));
  const rework = perSlice * reworkShare;
  const firstPass = perSlice - rework;
  const segments: BarSegment[] = [];
  if (firstPass > 0) segments.push({ pct: (firstPass / axisMax) * 100 });
  if (rework > 0) segments.push({ pct: (rework / axisMax) * 100, hatched: true });
  const parts: string[] = [];
  if (firstPass > 0) parts.push(`${dollars(firstPass)} first pass`);
  if (rework > 0) parts.push(`${dollars(rework)} rework`);
  return { segments, label: `${parts.join(', ')} per slice` };
}

function ReleaseRow({ release, axisMax, onSelect }: {
  readonly release: Release;
  readonly axisMax: number;
  readonly onSelect: (releaseId: string) => void;
}) {
  const shipped = release.state === 'released';
  const title = nameOf(release);
  const slices = `${release.sliceCount} ${release.sliceCount === 1 ? 'slice' : 'slices'}`;
  const perSlice = formatMoney(release.costPerSliceUsd, release.costSource);
  const median = clockSpan(release.medianDeliveryMs ?? release.avgDeliveryMs);
  const firstPass = percent(release.firstPassRate);
  const total = formatMoney(release.totalCostUsd, release.costSource);
  const bar = releaseSegments(release, axisMax);
  const spoken = `${title} · ${shipped ? 'Released' : release.state} · ${slices} · ${perSlice} per slice · median ${median} · ${firstPass} first pass · total ${total}`;

  return (
    <div role="row" className="border-b border-edge">
      <button
        type="button"
        aria-label={spoken}
        onClick={() => onSelect(release.releaseId)}
        className={cn(
          'flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-3.5 gap-y-1.5 py-3 text-left outline-none hover:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary sm:grid sm:gap-x-4 sm:gap-y-2 sm:py-2.5',
          RELEASES_GRID,
        )}
      >
        <span className="flex min-w-0 flex-1 items-center sm:flex-initial">
          <span className="min-w-0 flex-1">
            <span className="block truncate font-mono text-[13px] leading-[18px] font-medium text-foreground">{title}</span>
            <span className="flex items-center gap-1.5 truncate text-xs leading-4 font-normal text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', shipped ? 'bg-released' : 'bg-info')} />
                {shipped ? 'Released' : 'In progress'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{slices}</span>
            </span>
          </span>
        </span>
        <span className="order-2 basis-full min-w-0 sm:order-none sm:basis-auto">
          <EditorialBar segments={bar.segments} label={bar.label} />
        </span>
        <span className="order-1 text-sm font-semibold whitespace-nowrap text-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          {perSlice}
        </span>
        <span className="order-3 text-left text-[12.5px] whitespace-nowrap text-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          <span className="mr-1 text-muted-foreground sm:hidden">Median</span>
          {median}
        </span>
        <span className="order-3 text-left text-[12.5px] whitespace-nowrap text-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          <span className="mr-1 text-muted-foreground sm:hidden">1st</span>
          {firstPass}
        </span>
        <span className="order-3 text-left text-[12.5px] whitespace-nowrap text-muted-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          <span className="mr-1 sm:hidden">Total</span>
          {total}
        </span>
        <Icon name="chevron-right" size={14} className="order-1 shrink-0 justify-self-end text-muted-foreground sm:order-none" />
      </button>
    </div>
  );
}

/**
 * Efficiency v2 **Release efficiency** section: newest-first fused solid (first-pass) + `////` hatched (rework)
 * per-slice bar-table. Choosing a release calls `onSelectRelease`.
 */
export function ReleaseTrendsSection({ report, onSelectRelease }: {
  readonly report: Pick<Report, 'releases'>;
  readonly onSelectRelease: (releaseId: string) => void;
}) {
  const newestFirst = [...report.releases].sort(
    (a, b) => (b.releasedAt ?? b.createdAt) - (a.releasedAt ?? a.createdAt) || b.releaseId.localeCompare(a.releaseId),
  );
  const rawMax = newestFirst.reduce((max, r) => Math.max(max, r.costSource === 'unknown' ? 0 : (r.costPerSliceUsd ?? 0)), 0);
  const axisMax = niceAxisMax(rawMax > 0 ? rawMax : 1);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => (f === 0 ? '$0' : dollars(axisMax * f).replace(/\.00$/, '')));

  return (
    <section aria-label="Release efficiency" className="border-t border-edge pt-7 tabular-nums">
      <div className="mb-1.5 flex flex-wrap items-end justify-between gap-x-5 gap-y-1">
        <h2 className="m-0 text-[19px] leading-tight font-semibold tracking-[-0.01em] text-foreground">Release efficiency</h2>
        <span className="text-[12.5px] text-muted-foreground">Newest first · open a release to see its slices</span>
      </div>
      <p className="mt-0.5 mb-5 text-[13.5px] text-muted-foreground">
        Cost per slice, split into first-pass work and rework.{' '}
        <strong className="font-medium text-foreground">Shorter bars and less hatching mean a cleaner train.</strong>
      </p>

      {newestFirst.length === 0 ? (
        <p role="status" className="caption m-0 py-3 text-muted-foreground">No releases yet: trends appear once a release ships.</p>
      ) : (
        <>
          <div role="table" aria-label="Releases">
            <EditorialBarHeader
              gridClass={RELEASES_GRID}
              subjectLabel="Release"
              ticks={ticks}
              columns={['$/slice', 'Median', '1st pass', 'Total', '']}
            />
            {newestFirst.map((release) => (
              <ReleaseRow key={release.releaseId} release={release} axisMax={axisMax} onSelect={onSelectRelease} />
            ))}
          </div>
          <div className="mt-3 flex flex-wrap justify-between gap-x-6 gap-y-1.5 text-xs text-muted-foreground">
            <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={{ backgroundColor: 'color-mix(in srgb, var(--foreground) 58%, transparent)' }} />
                First pass
              </span>
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={hatchStyle()} />
                Rework
              </span>
            </span>
            <span>~ estimated from Relay&apos;s price list</span>
          </div>
        </>
      )}
    </section>
  );
}
