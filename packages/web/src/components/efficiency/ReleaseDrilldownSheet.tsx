import { isId, sliceStatusOf, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { DrillPage } from '../relay/Mobile';
import { EmptyState, FlatGroup, FlatList, FlatListRow, pressable } from '../relay/Panel';
import { SliceStatusBadge, SliceStatusIcon } from '../relay/Status';
import { DetailHeader, Page } from '../relay/Templates';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { useDrilldown } from './drilldown';
import { percent, span } from './format';

type ReportRelease = RpcOutput<'efficiency.report'>['releases'][number];
type Release = RpcOutput<'efficiency.releaseSlices'>;
type Slice = Release['slices'][number];

interface ReleaseDrilldownProps {
  readonly projectId: string;
  readonly releaseId: string;
  /** Already-loaded summary from `efficiency.report`, enriching the header without an extra fetch. */
  readonly releaseSummary?: ReportRelease | undefined;
  readonly phone?: boolean | undefined;
  readonly backHref: string;
  readonly onBack: () => void;
  /** Opens one slice's step waterfall. */
  readonly onSelectSlice: (sliceId: SliceId) => void;
}

const dayOf = (release: ReportRelease): string =>
  new Date(release.releasedAt ?? release.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

function releaseMetaParts(release: Release | null, summary: ReportRelease | undefined): readonly string[] {
  const parts: string[] = [];
  if (summary !== undefined) parts.push(dayOf(summary));
  const count = release?.totalSlices ?? summary?.sliceCount;
  if (count !== undefined) parts.push(`${count} ${count === 1 ? 'slice' : 'slices'}`);
  if (summary !== undefined) {
    parts.push(costText(summary.totalCostUsd, summary.costSource));
    if (summary.avgDeliveryMs !== null) parts.push(`avg ${span(summary.avgDeliveryMs)}`);
    parts.push(`${percent(summary.reworkRate)} rework`);
  }
  return parts;
}

const releaseTitleOf = (release: Release | null, summary: ReportRelease | undefined) => {
  const version = release?.version ?? summary?.version ?? null;
  const name = release?.title ?? summary?.title ?? null;
  if (name === null) return 'Release';
  return version === null ? name : <><span className="font-mono">{version}</span> · {name}</>;
};

const releaseStateLabel = (summary: ReportRelease) => {
  const { state } = summary;
  const shipped = state === 'released';
  return (
    <span className={cn('inline-flex items-center gap-1.5 font-medium', shipped ? 'text-released' : 'text-muted-foreground')}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {shipped ? 'Released' : state}
    </span>
  );
};

function ReleaseMeta({ release, summary }: { readonly release: Release | null; readonly summary: ReportRelease | undefined }) {
  const parts = releaseMetaParts(release, summary);
  if (summary === undefined && parts.length === 0) return null;
  return (
    <>
      {summary !== undefined && releaseStateLabel(summary)}
      {parts.map((part, at) => (
        <span key={part} className="inline-flex items-center gap-2.5">
          {(summary !== undefined || at > 0) && <span aria-hidden="true" className="opacity-50">·</span>}
          <span>{part}</span>
        </span>
      ))}
    </>
  );
}

function SliceRow({ slice, onSelect }: { readonly slice: Slice; readonly onSelect: (sliceId: SliceId) => void }) {
  const status = sliceStatusOf(slice);
  const id = isId('slice', slice.sliceId) ? slice.sliceId : null;
  const delivery = span(slice.deliveryMs);
  const cost = costText(slice.costUsd, slice.costSource);
  const repairs = `${slice.repairs} ${slice.repairs === 1 ? 'repair' : 'repairs'}`;
  const passLabel = slice.firstPass === null ? null : slice.firstPass ? 'First pass' : 'Reworked';
  const mobileMeta = [delivery, cost, repairs, passLabel].filter((part): part is string => part !== null).join(' · ');
  return (
    <FlatListRow data-slice={slice.sliceId} className="before:left-15 md:before:left-14">
      <div
        {...pressable(id === null ? undefined : () => onSelect(id))}
        className={cn(
          'touch-row flex min-h-14 min-w-0 items-center gap-3 px-4 py-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary max-md:active:bg-foreground/12 md:min-h-11 md:rounded-md md:px-3 md:py-1.5',
          id !== null && 'cursor-pointer',
        )}
      >
        <span className="grid size-8 shrink-0 place-items-center rounded-md border border-edge bg-secondary">
          <SliceStatusIcon status={status} size={16} animate={false} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px] font-medium">
            <span className="min-w-0 truncate">{slice.title}</span>
            <span className="hidden shrink-0 md:inline-flex"><SliceStatusBadge status={status} icon={false} /></span>
          </span>
          <span className="truncate text-xs leading-[18px] text-muted-foreground tabular-nums md:hidden">{mobileMeta}</span>
        </span>
        <span className="hidden shrink-0 items-center gap-4 text-xs leading-[18px] text-muted-foreground tabular-nums md:flex">
          <span>{delivery}</span>
          <span className="inline-flex items-center gap-1.5">
            <span className={slice.costSource === 'unknown' ? undefined : 'text-foreground'}>{cost}</span>
            <CostSourceBadge source={slice.costSource} focusable={false} />
          </span>
          <span>{repairs}</span>
          {passLabel !== null && <span>{passLabel}</span>}
        </span>
        <Icon name="chevron-right" className="shrink-0 text-muted-foreground" />
      </div>
    </FlatListRow>
  );
}

function ReleaseSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col">
      <span role="status" className="sr-only">Reading the release…</span>
      <FlatGroup label="Slices">
        <FlatList>
          {[0, 1, 2].map((index) => (
            <FlatListRow key={index} className="before:left-15 md:before:left-14">
              <div className="flex min-h-14 items-center gap-3 px-4 py-2 md:min-h-11 md:px-3">
                <Skeleton className="size-8 shrink-0 rounded-md" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-3/5" />
                  <Skeleton className="h-2.5 w-2/5 md:hidden" />
                </div>
                <Skeleton className="hidden h-3 w-28 md:block" />
              </div>
            </FlatListRow>
          ))}
        </FlatList>
      </FlatGroup>
    </div>
  );
}

function SliceList({ release, onSelect }: { readonly release: Release; readonly onSelect: (sliceId: SliceId) => void }) {
  return (
    <>
      <FlatGroup label="Slices" count={release.totalSlices}>
        {release.slices.length === 0 ? (
          <p role="status" className="caption m-0 px-4 py-2.5 text-muted-foreground md:px-0">This release has no slices.</p>
        ) : (
          <FlatList aria-label="Slices">
            {release.slices.map((slice) => <SliceRow key={slice.sliceId} slice={slice} onSelect={onSelect} />)}
          </FlatList>
        )}
      </FlatGroup>
      {release.truncated && (
        <p className="caption m-0 px-4 text-muted-foreground md:px-0">
          {`Showing the first ${release.slices.length} of ${release.totalSlices} slices.`}
        </p>
      )}
    </>
  );
}

/**
 * One release's slices as an inline desktop drill pane or a pushed mobile `DrillPage`: what each slice is, where it
 * stands, how long and how much it took, and whether it passed first time. Choosing one calls `onSelectSlice`.
 */
export function ReleaseDrilldownSheet({ projectId, releaseId, releaseSummary, phone = false, backHref, onBack, onSelectSlice }: ReleaseDrilldownProps) {
  return (
    <OpenRelease
      key={releaseId}
      projectId={projectId}
      releaseId={releaseId}
      releaseSummary={releaseSummary}
      phone={phone}
      backHref={backHref}
      onBack={onBack}
      onSelectSlice={onSelectSlice}
    />
  );
}

function OpenRelease({ projectId, releaseId, releaseSummary, phone, backHref, onBack, onSelectSlice }: ReleaseDrilldownProps & { readonly phone: boolean }) {
  const read = useDrilldown('efficiency.releaseSlices', { releaseId }, projectId);
  const release = read.value;
  const title = releaseTitleOf(release, releaseSummary);
  const meta = <ReleaseMeta release={release} summary={releaseSummary} />;
  const body = (
    <div aria-busy={read.pending} className="flex flex-col gap-4 pb-6">
      {read.error !== null && (
        <EmptyState
          tone="error"
          icon="circle-alert"
          title="Couldn't read this release"
          description={read.error}
          action={<Button variant="primary" onClick={read.retry}>Try again</Button>}
        />
      )}
      {release === null && read.error === null && <ReleaseSkeleton />}
      {release !== null && <SliceList release={release} onSelect={onSelectSlice} />}
    </div>
  );
  if (phone) {
    return (
      <DrillPage
        flush
        title="Efficiency"
        backLabel="Efficiency"
        backTo={backHref}
        header={<DetailHeader title={title} badges={meta} />}
      >
        {body}
      </DrillPage>
    );
  }
  return (
    <Page gap={4}>
      <DetailHeader
        back={{ label: 'All releases', onBack }}
        title={title}
        badges={meta}
        className="px-0 pt-0 pb-0 md:px-0 md:pt-0"
      />
      {body}
    </Page>
  );
}
