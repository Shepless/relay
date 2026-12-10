import { isId, sliceStatusOf, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { ChevronRight } from 'lucide-react';
import { Badge } from '../../ui/badge';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../ui/sheet';
import { SliceStatusBadge } from '../../ui/status-badge';
import { WorkTypeBadge } from '../../ui/work-type-badge';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { DRILLDOWN_SHEET, DrilldownNote, useDrilldown } from './drilldown';
import { span } from './format';

type Release = RpcOutput<'efficiency.releaseSlices'>;
type Slice = Release['slices'][number];

interface ReleaseDrilldownSheetProps {
  readonly projectId: string;
  /** The release shown, or null when the sheet is closed. */
  readonly releaseId: string | null;
  readonly onClose: () => void;
  /** Opens one slice's step waterfall. */
  readonly onSelectSlice: (sliceId: SliceId) => void;
}

function SliceRow({ slice, onSelect }: { readonly slice: Slice; readonly onSelect: (sliceId: SliceId) => void }) {
  const status = sliceStatusOf(slice);
  const id = isId('slice', slice.sliceId) ? slice.sliceId : null;
  return (
    <li>
      <button
        type="button"
        disabled={id === null}
        onClick={() => id !== null && onSelect(id)}
        className="flex w-full cursor-pointer flex-col gap-1.5 px-4 py-3 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none"
      >
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm font-medium">{slice.title}</span>
          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
          <WorkTypeBadge slug={slice.workflowSlug ?? slice.sliceKind} size="xs" />
          <SliceStatusBadge status={status} size="xs" dot />
          <span className="tabular-nums">{span(slice.deliveryMs)}</span>
          <span className="inline-flex items-center gap-1.5">
            <span className="tabular-nums">{costText(slice.costUsd, slice.costSource)}</span>
            <CostSourceBadge source={slice.costSource} focusable={false} />
          </span>
          <span className="tabular-nums">{`${slice.repairs} ${slice.repairs === 1 ? 'repair' : 'repairs'}`}</span>
          {/* neutral wording, not a status; a null is a slice with no measure, never a miss */}
          {slice.firstPass !== null && <Badge variant="outline" size="xs">{slice.firstPass ? 'First pass' : 'Reworked'}</Badge>}
        </span>
      </button>
    </li>
  );
}

function SliceList({ release, onSelect }: { readonly release: Release; readonly onSelect: (sliceId: SliceId) => void }) {
  if (release.slices.length === 0) return <div className="px-4"><DrilldownNote>This release has no slices.</DrilldownNote></div>;
  return (
    <>
      <ul aria-label="Slices" className="divide-y">
        {release.slices.map((slice) => <SliceRow key={slice.sliceId} slice={slice} onSelect={onSelect} />)}
      </ul>
      {release.truncated && <p className="border-t px-4 py-3 text-xs text-muted-foreground">{`Showing the first ${release.slices.length} of ${release.totalSlices} slices.`}</p>}
    </>
  );
}

function ReleaseBody({ projectId, releaseId, onSelectSlice }: Omit<ReleaseDrilldownSheetProps, 'releaseId' | 'onClose'> & { readonly releaseId: string }) {
  const read = useDrilldown('efficiency.releaseSlices', { releaseId }, projectId);
  const release = read.value;
  return (
    <>
      <SheetHeader className="pr-12">
        <SheetTitle>{release === null ? 'Release' : (release.version ?? release.title)}</SheetTitle>
        <SheetDescription>{release === null ? 'Its slices, and what each cost.' : `${release.title} · ${release.totalSlices} ${release.totalSlices === 1 ? 'slice' : 'slices'}`}</SheetDescription>
      </SheetHeader>
      <div aria-busy={read.pending} className="min-h-0 flex-1 overflow-y-auto border-t">
        {read.error !== null && <div className="px-4"><DrilldownNote onRetry={read.retry}>{`The release could not be read: ${read.error}`}</DrilldownNote></div>}
        {release === null && read.error === null && <div className="px-4"><DrilldownNote>Reading the release…</DrilldownNote></div>}
        {release !== null && <SliceList release={release} onSelect={onSelectSlice} />}
      </div>
    </>
  );
}

/** One release's slices in a contextual sheet: what each is, where it stands, how long and how much it took, and whether it passed first time. Choosing one calls `onSelectSlice`. */
export function ReleaseDrilldownSheet({ releaseId, onClose, ...body }: ReleaseDrilldownSheetProps) {
  return (
    <Sheet open={releaseId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className={DRILLDOWN_SHEET}>
        {releaseId !== null && <ReleaseBody key={releaseId} releaseId={releaseId} {...body} />}
      </SheetContent>
    </Sheet>
  );
}
