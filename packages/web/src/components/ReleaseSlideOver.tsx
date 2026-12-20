import { sliceStatusOf, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { Textarea } from '../ui/textarea';
import { Button } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { StatusRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { Sheet } from './relay/Templates';
import { Tabs } from './relay/Tabs';
import { plainTitle } from './display-subject';
import { S1StepTrack } from './StepTrack';
import { SLICE_STATUS_TONE, workTypeFromSlug } from './relay/Status';
import { ChatMarkdown } from './ChatMarkdown';
import { ReleaseDiffDrawer } from './diff/ReleaseDiffDrawer';
import { CopyButton } from './CodeBlock';
import { shownMilestoneCode } from './MilestoneParts';
import { SliceSlideOver } from './SliceSlideOver';
import { ago } from './work-index';
import { hasPublishImages, PublishImages, type useImageDecisions } from './ReleasePublishPlan';
import { slicesWord } from './release-train';
import { ReleaseNotices, ReleaseStatus, hasReleaseNotice, milestoneName, pastPublishPoint, releaseStatusOf, stepTrackOf, type Release } from './release-parts';

type PullRequest = RpcOutput<'release.pullRequests'>['open'][number];
export type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number] & {
  /** Roadmap code for the slice, e.g. `M143 · 46` or `46`. */
  readonly code: string;
};
export type Pulls = { readonly open: readonly PullRequest[]; readonly error: string | null };

interface ReleaseSlideOverProps {
  readonly projectId: string;
  readonly release: Release;
  readonly slices: readonly PlanSlice[] | null;
  readonly count: number | undefined;
  readonly pulls: Pulls;
  readonly phone: boolean;
  readonly busy: boolean;
  readonly aborting: boolean;
  readonly onAbort: () => void;
  readonly notes: ReturnType<typeof useReleaseNotes>;
  readonly images: ReturnType<typeof useImageDecisions>;
  readonly planError: string | null;
  readonly focusCard: () => void;
  readonly footer: ReactNode;
  readonly onClose: () => void;
}

export function ReleaseSlideOver(props: ReleaseSlideOverProps) {
  const { projectId, release, count, phone, onClose } = props;
  const [tab, setTab] = useState('overview');
  const [openSliceId, setOpenSliceId] = useState<SliceId | null>(null);
  const openSlice = openSliceId === null ? undefined : props.slices?.find((slice) => slice.sliceId === openSliceId);
  const tabs = [
    { value: 'overview', label: 'Overview' },
    { value: 'slices', label: 'Slices', count: phone ? undefined : count },
    { value: 'changes', label: 'Changes' },
  ];
  return (
    <>
      <Sheet open kind="inspector" onOpenChange={(open) => !open && onClose()}
        onCloseAutoFocus={(event) => {
          if (document.activeElement !== document.body) return;
          event.preventDefault();
          props.focusCard();
        }}
        className="tabular-nums wrap-anywhere max-md:h-[90dvh] [&>header>div]:items-start"
        breadcrumb={release.version === null ? 'Release' : `Release ${release.version}`}
        wrapTitle title={plainTitle(milestoneName(release))}
        badges={<ReleaseMetadata release={release} count={count} />}
        below={<div className="border-b border-hairline px-4 pb-4 md:px-6 [&_button]:px-1"><Tabs variant="row" items={tabs} value={tab} onValueChange={setTab} /></div>}
        footer={release.state === 'released' ? null : <ReleaseFooter {...props} />}>
        <div className="flex min-w-0 flex-col gap-4 p-4 text-[13px] md:px-6">
          {tab === 'overview' && <Overview {...props} />}
          {tab === 'slices' && <ReleaseSlices {...props} onOpenSlice={setOpenSliceId} />}
          {props.images.error !== null && <p role="alert" className="small text-destructive">Image update failed · {props.images.error}</p>}
          {tab === 'changes' && <ReleaseDiffDrawer projectId={projectId} releaseId={release.releaseId} />}
        </div>
      </Sheet>
      <SliceSlideOver
        projectId={projectId}
        sliceId={openSliceId}
        place={openSlice?.code}
        onClose={() => setOpenSliceId(null)}
        onOpenSlice={setOpenSliceId}
      />
    </>
  );
}

function ReleaseMetadata({ release, count }: Pick<ReleaseSlideOverProps, 'release' | 'count'>) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs text-muted-foreground">
      <ReleaseStatus {...releaseStatusOf(release)} />
      {count !== undefined && <span>{slicesWord(count)}</span>}
      {release.commitId !== null && <CommitLine commitId={release.commitId} />}
      <span>{ago(release.releasedAt ?? release.updatedAt)}</span>
    </div>
  );
}

function ReleaseFooter({ release, busy, aborting, onAbort, footer }: ReleaseSlideOverProps) {
  const preparing = release.state === 'pending' || release.state === 'running';
  return (
    <>
      {preparing && <Button variant="danger" className="ml-auto max-md:w-full" size="md" loading={aborting} disabled={busy || pastPublishPoint(release)} onClick={onAbort}>Abort release</Button>}
      {footer}
    </>
  );
}

function ContributingMilestones({ milestones }: { readonly milestones: NonNullable<Release['milestones']> }) {
  if (milestones.length === 0) return null;
  return (
    <DetailSection title={milestones.length === 1 ? 'Milestone' : 'Milestones'}>
      <ul aria-label="Contributing milestones" className="flex flex-col gap-1 text-[13px]">
        {milestones.map((milestone) => {
          const code = shownMilestoneCode(milestone);
          const heading = code === null ? milestone.title : `${code} · ${milestone.title}`;
          const suffix = ` · ${slicesWord(milestone.sliceCount)}${milestone.released ? ' · milestone complete' : ''}`;
          return (
            <li key={milestone.milestoneId} className="min-w-0">
              <span className="text-foreground">{heading}</span>
              <span className="text-muted-foreground">{suffix}</span>
            </li>
          );
        })}
      </ul>
    </DetailSection>
  );
}

function Overview(props: ReleaseSlideOverProps) {
  const { release, pulls, phone, images: actions } = props;
  const track = release.steps.length > 0;
  const images = hasPublishImages(release);
  const notices = release.state !== 'released' && (hasReleaseNotice(release) || isVerifying(release));
  return (
    <>
      {track && <DetailSection title="Steps"><S1StepTrack steps={stepTrackOf(release.steps)} /></DetailSection>}
      {notices && <FlightNotices release={release} phone={phone} />}
      <ReleaseNotesEditor {...props} />
      <ContributingMilestones milestones={release.milestones ?? []} />
      {images && <PublishImages release={release} actions={actions} />}
      <PullRequests pulls={pulls} />
    </>
  );
}

/** Still in the pre-publish verify phase (not yet building, tagging, or pushing). */
const isVerifying = (release: Release): boolean => (release.state === 'pending' || release.state === 'running') && release.publishPhase == null;

function ReleaseFailed({ release, phone }: { readonly release: Release; readonly phone: boolean }) {
  const detail = release.lastError?.trim() || 'No reason was recorded';
  if (release.publishPhase == null) {
    return <Callout tone="destructive" icon="circle-alert" stacked={phone} title="Verify failed in the clean worktree" description={`${detail}. Nothing was published. Fix it and retry, or dismiss this cut.`} />;
  }
  const suffix = pastPublishPoint(release) ? 'Fix it and retry to finish publishing.' : 'Nothing was pushed. Fix it and retry, or dismiss this cut.';
  return <Callout tone="destructive" icon="circle-alert" stacked={phone} title="Publish failed" description={`${detail}. ${suffix}`} />;
}

/** What a release in flight says about itself under its track: why it failed, its notices, or the clean-worktree check it is on. */
function FlightNotices({ release, phone }: { readonly release: Release; readonly phone: boolean }) {
  return (
    <>
      {release.state === 'held'
        ? <ReleaseFailed release={release} phone={phone} />
        : hasReleaseNotice(release) && <ReleaseNotices release={release} />}
      {isVerifying(release) && <p className="text-xs text-muted-foreground">Verifying in a clean worktree · your checkout is untouched</p>}
    </>
  );
}

/** The open pull requests, or why they could not be read. */
function PullRequests({ pulls }: { readonly pulls: Pulls }) {
  return (
    <>
      {pulls.error !== null && <p className="text-xs text-muted-foreground">{pulls.error}</p>}
      {pulls.open.length > 0 && (
        <DetailSection title="Open pull requests">
          <ul aria-label="Open pull requests" className="flex flex-col gap-1">
            {pulls.open.map((pull) => (
              <li key={pull.number} className="flex min-w-0 items-center gap-2">
                <a href={pull.url} target="_blank" rel="noreferrer" className="caption text-primary hover:underline">#{pull.number}</a>
                <span className="min-w-0 truncate">{pull.title}</span>
              </li>
            ))}
          </ul>
        </DetailSection>
      )}
    </>
  );
}

/** The commit the release was cut from, shortened, with a copy of the whole SHA. */
function CommitLine({ commitId }: { readonly commitId: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <code title={commitId} className="font-mono text-foreground">{commitId.slice(0, 7)}</code>
      <CopyButton text={commitId} label="Copy commit SHA" iconOnly />
    </div>
  );
}

function DetailSection({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="min-w-0">
      <h4 className="small mb-2 text-muted-foreground">{title}</h4>
      {children}
    </div>
  );
}

function ReleaseSlices({ slices, planError, count, onOpenSlice }: ReleaseSlideOverProps & { readonly onOpenSlice: (sliceId: SliceId) => void }) {
  if (slices?.length) return <IncludedSlices slices={slices} onOpenSlice={onOpenSlice} />;
  if (planError !== null) return <p role="alert" className="small text-destructive">{planError}</p>;
  if (slices === null) {
    return (
      <div role="status" aria-label="Loading slices" aria-busy="true" className="flex flex-col gap-2">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  }
  return <p>{count ? 'Slice details unavailable.' : 'No slices recorded.'}</p>;
}

/** Every slice included in the release as dense hairline rows that open the slice drawer. */
function IncludedSlices({ slices, onOpenSlice }: { readonly slices: readonly PlanSlice[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <div role="list" aria-label="Included slices" className="-mx-4 flex min-w-0 flex-col border-y border-hairline md:-mx-6">
      {slices.map((slice) => {
        const status = sliceStatusOf(slice);
        return (
          <div
            key={slice.sliceId}
            role="listitem"
            data-slice={slice.sliceId}
            className="relative wrap-anywhere before:pointer-events-none before:absolute before:right-3 before:top-0 before:left-10 before:h-px before:bg-hairline first:before:hidden hover:bg-secondary focus-within:bg-secondary"
          >
            <StatusRow
              layout="dense"
              tone={SLICE_STATUS_TONE[status.kind]}
              code={slice.code}
              title={plainTitle(slice.title)}
              workType={workTypeFromSlug(slice.workflowSlug)}
              onClick={() => onOpenSlice(slice.sliceId)}
            />
          </div>
        );
      })}
    </div>
  );
}

const sourceNote = (release: Release): string => {
  if (release.notesSource === 'owner') return 'edited by you';
  if (release.notesSource === 'deterministic') return "Relay's own summary";
  return release.notesModel == null ? 'drafted by Relay' : `drafted by ${release.notesModel}`;
};

/** Notes stay the owner's to change while the release is safe to refresh (not running, released, or at git/push). */
const notesEditable = (release: Release): boolean =>
  (release.state === 'pending' || release.state === 'awaiting_gate' || release.state === 'held')
  && !pastPublishPoint(release);

export function useReleaseNotes(save: (notes: string) => void, saving: boolean) {
  const [draft, setDraft] = useState<string | null>(null);
  return { save, saving, draft, setDraft };
}

function ReleaseNotesEditor({ release, phone, busy, notes }: ReleaseSlideOverProps) {
  const segmentSize = phone ? 'touch' : 'sm';
  const { save, saving, draft, setDraft } = notes;
  const editable = notesEditable(release);
  const preview = !editable || draft === null;
  return (
    <section aria-label="Release notes" className="flex min-w-0 flex-col gap-3 rounded-lg border border-hairline bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">Release notes <small className="text-muted-foreground">{`· ${sourceNote(release)}${editable ? ' · editable until you publish' : ''}`}</small></span>
        <span className="flex-1" />
        {editable && (
          <SegmentedControl aria-label="Notes mode" size={segmentSize} value={preview ? 'preview' : 'edit'}
            onValueChange={(next) => setDraft(next === 'edit' ? release.notes : null)}
            items={[{ value: 'preview', label: 'Preview' }, { value: 'edit', label: 'Edit' }]}
          />
        )}
      </div>
      {preview
        ? <div className="min-w-0 text-[13px] [overflow-wrap:anywhere]">{release.notes.trim() === '' ? <span className="text-muted-foreground">No notes yet.</span> : <ChatMarkdown text={release.notes} streaming={false} renderCard={() => null} />}</div>
        : (
          <>
            <Textarea aria-label="Release notes markdown" rows={10} className="font-mono" value={draft} onChange={(event) => setDraft(event.target.value)} />
            <div className="flex gap-1.5">
              <Button size="sm" variant="primary" loading={saving} disabled={busy || draft === release.notes} onClick={() => save(draft)}>Save notes</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Discard</Button>
            </div>
          </>
        )}
    </section>
  );
}
