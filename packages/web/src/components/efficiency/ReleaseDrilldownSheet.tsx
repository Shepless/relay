import { isId, sliceStatusOf, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { DrillPage } from '../relay/Mobile';
import { EmptyState } from '../relay/Panel';
import { SliceStatusIcon } from '../relay/Status';
import { DetailHeader, Page } from '../relay/Templates';
import { useDrilldown } from './drilldown';
import { clockSpan, DASH, dollars } from './format';
import { SliceWaterfallSheet } from './SliceWaterfallSheet';

type ReportRelease = RpcOutput<'efficiency.report'>['releases'][number];
type Release = RpcOutput<'efficiency.releaseSlices'>;
type Slice = Release['slices'][number];

interface ReleaseDrilldownProps {
  readonly projectId: string;
  readonly releaseId: string;
  /** Already-loaded summary from `efficiency.report`, enriching the header without an extra fetch. */
  readonly releaseSummary?: ReportRelease | undefined;
  /** Active slice shown in the right pane on desktop 2-pane drill. */
  readonly selectedSliceId?: SliceId | null | undefined;
  readonly phone?: boolean | undefined;
  readonly backHref: string;
  readonly onBack: () => void;
  /** Opens one slice's step waterfall. */
  readonly onSelectSlice: (sliceId: SliceId) => void;
}

const sortCostliestFirst = (slices: readonly Slice[]): Slice[] =>
  [...slices].sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || (b.deliveryMs ?? -1) - (a.deliveryMs ?? -1) || a.sliceId.localeCompare(b.sliceId));

const formatSliceCost = (slice: Slice): string => {
  if (slice.costUsd === null || slice.costSource === 'unknown') return DASH;
  const text = dollars(slice.costUsd);
  return slice.costSource === 'estimated' || slice.costSource === 'mixed' ? `~${text}` : text;
};

const repairsText = (repairs: number): string => (repairs === 0 ? 'first pass' : `${repairs} ${repairs === 1 ? 'repair' : 'repairs'}`);

const releaseLabelOf = (release: Release | null, summary: ReportRelease | undefined): string =>
  release?.version ?? summary?.version ?? release?.title ?? summary?.title ?? 'Release';

function SliceRailItem({ slice, selected, onSelect }: {
  readonly slice: Slice;
  readonly selected: boolean;
  readonly onSelect: (sliceId: SliceId) => void;
}) {
  const id = isId('slice', slice.sliceId) ? slice.sliceId : null;
  const cost = formatSliceCost(slice);
  const sub = `${repairsText(slice.repairs)} · ${clockSpan(slice.deliveryMs)}`;
  return (
    <li data-slice={slice.sliceId}>
      <button
        type="button"
        disabled={id === null}
        aria-current={selected ? 'true' : undefined}
        onClick={id === null ? undefined : () => onSelect(id)}
        className={cn(
          'grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] gap-x-2.5 gap-y-0.5 rounded-md px-2.5 py-2 text-left text-[13px] outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-default',
          selected ? 'bg-selected text-foreground' : 'hover:bg-foreground/5',
        )}
      >
        <span className="truncate font-medium text-foreground">{slice.title}</span>
        <span className={cn('whitespace-nowrap tabular-nums', cost === DASH ? 'text-muted-foreground' : 'font-medium text-foreground')}>{cost}</span>
        <span className="col-span-full truncate text-xs text-muted-foreground tabular-nums">{sub}</span>
      </button>
    </li>
  );
}

function PhoneSliceRow({ slice, onSelect }: { readonly slice: Slice; readonly onSelect: (sliceId: SliceId) => void }) {
  const status = sliceStatusOf(slice);
  const id = isId('slice', slice.sliceId) ? slice.sliceId : null;
  const meta = `${repairsText(slice.repairs)} · ${clockSpan(slice.deliveryMs)} · ${formatSliceCost(slice)}`;
  return (
    <li data-slice={slice.sliceId} className="border-b border-edge">
      <button
        type="button"
        disabled={id === null}
        onClick={id === null ? undefined : () => onSelect(id)}
        className="touch-row flex min-h-14 w-full min-w-0 cursor-pointer items-center gap-3 px-4 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary active:bg-foreground/12 disabled:cursor-default"
      >
        <SliceStatusIcon status={status} size={16} animate={false} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13px] leading-[18px] font-medium text-foreground">{slice.title}</span>
          <span className="truncate text-xs leading-[18px] text-muted-foreground tabular-nums">{meta}</span>
        </span>
        <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function RailSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-2">
      <span role="status" className="sr-only">Reading the release…</span>
      <Skeleton className="h-3 w-36" />
      {[0, 1, 2, 3].map((idx) => (
        <div key={idx} className="flex flex-col gap-1.5 rounded-md px-2.5 py-2">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-3.5 w-3/5" />
            <Skeleton className="h-3.5 w-12" />
          </div>
          <Skeleton className="h-2.5 w-2/5" />
        </div>
      ))}
    </div>
  );
}

function Breadcrumb({ releaseLabel, sliceTitle, onBack }: {
  readonly releaseLabel: string;
  readonly sliceTitle?: string | undefined;
  readonly onBack: () => void;
}) {
  return (
    <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
      <button
        type="button"
        aria-label="Back to Releases"
        onClick={onBack}
        className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
      >
        <Icon name="arrow-left" size={14} />
        <span>Releases</span>
      </button>
      <span aria-hidden="true">/</span>
      <span className={cn('font-mono', sliceTitle === undefined ? 'font-medium text-foreground' : 'text-muted-foreground')}>{releaseLabel}</span>
      {sliceTitle !== undefined && (
        <>
          <span aria-hidden="true">/</span>
          <span className="truncate font-medium text-foreground">{sliceTitle}</span>
        </>
      )}
    </nav>
  );
}

/**
 * One release's costliest-first slice rail and embedded step waterfall on desktop (2-pane drill),
 * or a pushed mobile `DrillPage` slice list on `<768px`.
 */
export function ReleaseDrilldownSheet({ projectId, releaseId, releaseSummary, selectedSliceId = null, phone = false, backHref, onBack, onSelectSlice }: ReleaseDrilldownProps) {
  return (
    <OpenRelease
      key={releaseId}
      projectId={projectId}
      releaseId={releaseId}
      releaseSummary={releaseSummary}
      selectedSliceId={selectedSliceId}
      phone={phone}
      backHref={backHref}
      onBack={onBack}
      onSelectSlice={onSelectSlice}
    />
  );
}

function DesktopRailBody({ read, release, orderedSlices, selectedSliceId, onSelectSlice }: {
  readonly read: ReturnType<typeof useDrilldown<'efficiency.releaseSlices'>>;
  readonly release: Release | null;
  readonly orderedSlices: readonly Slice[];
  readonly selectedSliceId: SliceId | null;
  readonly onSelectSlice: (sliceId: SliceId) => void;
}) {
  if (read.error !== null) {
    return (
      <EmptyState
        tone="error"
        icon="circle-alert"
        title="Couldn't read this release"
        description={read.error}
        action={<Button variant="primary" onClick={read.retry}>Try again</Button>}
      />
    );
  }
  if (release === null) return <RailSkeleton />;
  return (
    <>
      <div className="mb-2 font-mono text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase tabular-nums">
        {`${release.totalSlices} ${release.totalSlices === 1 ? 'slice' : 'slices'} · costliest first`}
      </div>
      {orderedSlices.length === 0 ? (
        <p role="status" className="caption m-0 py-2.5 text-muted-foreground">This release has no slices.</p>
      ) : (
        <ul aria-label="Slices" className="m-0 flex list-none flex-col gap-0.5 p-0">
          {orderedSlices.map((slice) => (
            <SliceRailItem
              key={slice.sliceId}
              slice={slice}
              selected={slice.sliceId === selectedSliceId}
              onSelect={onSelectSlice}
            />
          ))}
        </ul>
      )}
      {release.truncated && (
        <p className="caption m-0 pt-2 text-muted-foreground">{`Showing the first ${release.slices.length} of ${release.totalSlices} slices.`}</p>
      )}
    </>
  );
}

function PhoneReleaseBody({ read, release, orderedSlices, onSelectSlice }: {
  readonly read: ReturnType<typeof useDrilldown<'efficiency.releaseSlices'>>;
  readonly release: Release | null;
  readonly orderedSlices: readonly Slice[];
  readonly onSelectSlice: (sliceId: SliceId) => void;
}) {
  if (read.error !== null) {
    return (
      <EmptyState
        tone="error"
        icon="circle-alert"
        title="Couldn't read this release"
        description={read.error}
        action={<Button variant="primary" onClick={read.retry}>Try again</Button>}
      />
    );
  }
  if (release === null) return <div className="px-4 pt-2"><RailSkeleton /></div>;
  return (
    <>
      {orderedSlices.length === 0 ? (
        <p role="status" className="caption m-0 px-4 py-3 text-muted-foreground">This release has no slices.</p>
      ) : (
        <ul aria-label="Slices" className="m-0 list-none border-t border-edge p-0">
          {orderedSlices.map((slice) => <PhoneSliceRow key={slice.sliceId} slice={slice} onSelect={onSelectSlice} />)}
        </ul>
      )}
      {release.truncated && (
        <p className="caption m-0 px-4 pt-2 text-muted-foreground">{`Showing the first ${release.slices.length} of ${release.totalSlices} slices.`}</p>
      )}
    </>
  );
}

function OpenRelease({ projectId, releaseId, releaseSummary, selectedSliceId = null, phone, backHref, onBack, onSelectSlice }: ReleaseDrilldownProps & { readonly phone: boolean }) {
  const read = useDrilldown('efficiency.releaseSlices', { releaseId }, projectId);
  const release = read.value;
  const releaseLabel = releaseLabelOf(release, releaseSummary);
  const orderedSlices = release === null ? [] : sortCostliestFirst(release.slices);
  const activeSlice = selectedSliceId === null ? undefined : orderedSlices.find((s) => s.sliceId === selectedSliceId);

  if (phone) {
    const badges = release === null ? undefined : `${release.totalSlices} ${release.totalSlices === 1 ? 'slice' : 'slices'} · costliest first`;
    return (
      <DrillPage
        flush
        title="Efficiency"
        backLabel="Efficiency"
        backTo={backHref}
        header={<DetailHeader title={<span className="font-mono">{releaseLabel}</span>} badges={badges} />}
      >
        <div aria-busy={read.pending} className="pb-6">
          <PhoneReleaseBody read={read} release={release} orderedSlices={orderedSlices} onSelectSlice={onSelectSlice} />
        </div>
      </DrillPage>
    );
  }

  return (
    <Page gap={4}>
      <div data-slot="detail-header" className="flex flex-col gap-3">
        <Breadcrumb releaseLabel={releaseLabel} sliceTitle={activeSlice?.title} onBack={onBack} />
      </div>

      <div aria-busy={read.pending} className="grid grid-cols-1 items-start gap-8 pb-6 lg:grid-cols-[minmax(0,18.75rem)_minmax(0,1fr)]">
        <section aria-label="Slices" className="min-w-0">
          <DesktopRailBody read={read} release={release} orderedSlices={orderedSlices} selectedSliceId={selectedSliceId} onSelectSlice={onSelectSlice} />
        </section>

        <div className="min-w-0">
          {selectedSliceId !== null ? (
            <SliceWaterfallSheet
              embedded
              projectId={projectId}
              sliceId={selectedSliceId}
              backLabel={releaseLabel}
            />
          ) : (
            <div className="flex flex-col items-start gap-1 border-t border-edge pt-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
              <h2 className="m-0 text-base font-semibold text-foreground">Slice waterfall</h2>
              <p role="status" className="m-0 text-[13px] text-muted-foreground">
                Select a slice from the left rail to inspect its steps, checks, and cost over time.
              </p>
            </div>
          )}
        </div>
      </div>
    </Page>
  );
}
