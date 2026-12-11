import { isId, sliceStatusOf, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Badge } from '../relay/Badge';
import { Panel, StatusRow } from '../relay/Panel';
import { SLICE_STATUS_TONE, SliceStatusBadge, workTypeFromSlug } from '../relay/Status';
import { Sheet } from '../relay/Templates';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { useDrilldown } from './drilldown';
import { span } from './format';
import { ReportNote } from './ReportNote';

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

function SliceRow({ slice, stacked, onSelect }: { readonly slice: Slice; readonly stacked: boolean; readonly onSelect: (sliceId: SliceId) => void }) {
  const status = sliceStatusOf(slice);
  const id = isId('slice', slice.sliceId) ? slice.sliceId : null;
  return (
    <StatusRow
      layout={stacked ? 'stacked' : 'inline'}
      tone={SLICE_STATUS_TONE[status.kind]}
      title={slice.title}
      workType={workTypeFromSlug(slice.workflowSlug ?? slice.sliceKind)}
      badge={<SliceStatusBadge status={status} icon={false} />}
      meta={(
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>{span(slice.deliveryMs)}</span>
          <span className="inline-flex items-center gap-1.5">
            <span>{costText(slice.costUsd, slice.costSource)}</span>
            <CostSourceBadge source={slice.costSource} focusable={false} />
          </span>
          <span>{`${slice.repairs} ${slice.repairs === 1 ? 'repair' : 'repairs'}`}</span>
          {/* neutral wording, not a status; a null is a slice with no measure, never a miss */}
          {slice.firstPass !== null && <Badge variant="outline">{slice.firstPass ? 'First pass' : 'Reworked'}</Badge>}
        </span>
      )}
      {...(id === null ? {} : { onClick: () => onSelect(id) })}
    />
  );
}

function SliceList({ release, onSelect }: { readonly release: Release; readonly onSelect: (sliceId: SliceId) => void }) {
  const stacked = useMediaQuery(BELOW_MD);
  if (release.slices.length === 0) return <Panel><ReportNote>This release has no slices.</ReportNote></Panel>;
  return (
    <>
      <Panel title="Slices" count={release.totalSlices}>
        {release.slices.map((slice) => <SliceRow key={slice.sliceId} slice={slice} stacked={stacked} onSelect={onSelect} />)}
      </Panel>
      {release.truncated && <p className="small m-0 text-muted-foreground">{`Showing the first ${release.slices.length} of ${release.totalSlices} slices.`}</p>}
    </>
  );
}

/**
 * One release's slices in an inspector sheet: what each is, where it stands, how long and how much it took, and whether it
 * passed first time. Choosing one calls `onSelectSlice`. Closed (no release), it draws nothing; each release reads its own slices.
 */
export function ReleaseDrilldownSheet({ projectId, releaseId, onClose, onSelectSlice }: ReleaseDrilldownSheetProps) {
  return releaseId === null ? null : <OpenRelease key={releaseId} projectId={projectId} releaseId={releaseId} onClose={onClose} onSelectSlice={onSelectSlice} />;
}

function OpenRelease({ projectId, releaseId, onClose, onSelectSlice }: Omit<ReleaseDrilldownSheetProps, 'releaseId'> & { readonly releaseId: string }) {
  const read = useDrilldown('efficiency.releaseSlices', { releaseId }, projectId);
  const release = read.value;
  const slices = release === null ? null : `${release.totalSlices} ${release.totalSlices === 1 ? 'slice' : 'slices'}`;
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      kind="inspector"
      className="max-md:h-[92vh]"
      title={release === null ? 'Release' : (release.version ?? release.title)}
      breadcrumb={release === null ? null : release.version === null ? slices : `${release.title} · ${slices}`}
    >
      <div aria-busy={read.pending} className="flex flex-col gap-4 p-4 md:px-6">
        {read.error !== null && <Panel tone="failed"><ReportNote onRetry={read.retry}>{`The release could not be read: ${read.error}`}</ReportNote></Panel>}
        {release === null && read.error === null && <ReportNote>Reading the release…</ReportNote>}
        {release !== null && <SliceList release={release} onSelect={onSelectSlice} />}
      </div>
    </Sheet>
  );
}
