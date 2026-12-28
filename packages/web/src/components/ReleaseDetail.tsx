import { sliceStatusOf, splitDetails, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { Button } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { FlatGroup, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { SLICE_STATUS_TONE, workTypeFromSlug } from './relay/Status';
import { Tabs, TabViewport } from './relay/Tabs';
import { DetailHeader } from './relay/Templates';
import { plainTitle } from './display-subject';
import { S1StepTrack } from './StepTrack';
import { ChatMarkdown } from './ChatMarkdown';
import { ReleaseChangesTab } from './diff/SliceChangesTab';
import { CopyButton } from './CodeBlock';
import { shownMilestoneCode } from './MilestoneParts';
import { SliceSlideOver } from './SliceSlideOver';
import { ago } from './work-index';
import { hasPublishImages, PublishImages, type useImageDecisions } from './ReleasePublishPlan';
import { QUICK_TASKS, slicesWord, tasksWord } from './release-train';
import { ReleaseVersionPicker, type VersionController } from './ReleaseVersionPicker';
import { ReleaseNotices, ReleaseStatus, StepElapsed, editableBeforePublish, hasReleaseNotice, milestoneName, pastPublishPoint, releaseStatusOf, stepTrackOf, versionEditable, type Release } from './release-parts';

type PullRequest = RpcOutput<'release.pullRequests'>['open'][number];
export type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number] & {
  /** Roadmap code for the slice, e.g. `M143 · 46` or `46`; a standalone quick task has none. */
  readonly code?: string;
};
export type Pulls = { readonly open: readonly PullRequest[]; readonly error: string | null };

interface ReleaseNotesController {
  readonly save: (notes: string) => void;
  readonly saving: boolean;
  readonly draft: string | null;
  readonly setDraft: (draft: string | null) => void;
}

interface ReleaseDetailHeaderProps {
  readonly release: Release;
  readonly count: number | undefined;
  readonly actions?: ReactNode;
  readonly embedded?: boolean;
}

/** The short name a release goes by: the TopBar title on the phone, the breadcrumb on desktop. */
export const releaseShortTitle = (release: Release): string => (release.version === null ? 'Release' : `Release ${release.version}`);

export function ReleaseDetailHeader({ release, count, actions, embedded = false }: ReleaseDetailHeaderProps) {
  return (
    <DetailHeader
      // On the phone the TopBar already names the release; the short code is stated once.
      breadcrumb={embedded ? releaseShortTitle(release) : undefined}
      title={plainTitle(milestoneName(release))}
      actions={actions}
      badges={<ReleaseMetadata release={release} count={count} />}
      className={embedded ? 'px-0 pt-0 pb-0 md:px-0 md:pt-0' : undefined}
    />
  );
}

interface ReleaseDetailTabsProps {
  readonly tab: string;
  readonly count: number | undefined;
  readonly phone: boolean;
  readonly embedded?: boolean;
  readonly onTabChange: (tab: string) => void;
}

export function ReleaseDetailTabs({ tab, count, phone, embedded = false, onTabChange }: ReleaseDetailTabsProps) {
  const items = [
    { value: 'overview', label: 'Overview' },
    { value: 'slices', label: 'Slices', count: phone ? undefined : count },
    { value: 'changes', label: 'Changes' },
  ];
  return (
    <div className={cn('border-b border-hairline px-4 pt-0.5 pb-2.5 md:px-6 md:pt-0 md:pb-4 [&_button]:px-1', embedded && '-mx-4 -mb-3 md:-mx-6 md:-mb-4')}>
      <Tabs variant="row" items={items} value={tab} onValueChange={onTabChange} />
    </div>
  );
}

interface ReleaseDetailBodyProps {
  readonly projectId: string;
  readonly release: Release;
  readonly tab: string;
  readonly slices: readonly PlanSlice[] | null;
  readonly count: number | undefined;
  readonly pulls: Pulls;
  readonly phone: boolean;
  readonly busy: boolean;
  readonly notes: ReleaseNotesController;
  readonly version: VersionController;
  readonly images: ReturnType<typeof useImageDecisions>;
  readonly planError: string | null;
  readonly embedded?: boolean;
}

function ReleaseImageError({ error, padded }: { readonly error: string | null; readonly padded: boolean }) {
  if (error === null) return null;
  return <p role="alert" className={cn('small text-destructive', padded && 'px-4 pt-3')}>Image update failed · {error}</p>;
}

const RELEASE_TAB_ORDER = ['overview', 'slices', 'changes'] as const;

export function ReleaseDetailBody(props: ReleaseDetailBodyProps) {
  const { projectId, release, tab, images, embedded = false } = props;
  const [openSliceId, setOpenSliceId] = useState<SliceId | null>(null);
  const openSlice = openSliceId === null ? undefined : props.slices?.find((slice) => slice.sliceId === openSliceId);
  const slicesTab = tab === 'slices';
  return (
    <>
      <TabViewport
        order={RELEASE_TAB_ORDER}
        value={tab}
        className={cn(
          'flex min-w-0 flex-col tabular-nums',
          slicesTab ? cn('gap-3', !embedded && 'py-2') : cn('gap-4 text-[13px] wrap-anywhere', !embedded && 'p-4'),
        )}
      >
        {slicesTab ? <ReleaseSlices {...props} embedded={embedded} onOpenSlice={setOpenSliceId} /> : null}
        {tab === 'overview' && <Overview {...props} />}
        <ReleaseImageError error={images.error} padded={!embedded && slicesTab} />
        {tab === 'changes' && <ReleaseChangesTab projectId={projectId} releaseId={release.releaseId} />}
      </TabViewport>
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

function ReleaseMetadata({ release, count }: Pick<ReleaseDetailHeaderProps, 'release' | 'count'>) {
  return (
    <>
      <ReleaseStatus {...releaseStatusOf(release)} />
      {count !== undefined && <span>{slicesWord(count)}</span>}
      {release.commitId !== null && <CommitLine commitId={release.commitId} />}
      <span>{ago(release.releasedAt ?? release.updatedAt)}</span>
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

function Overview(props: ReleaseDetailBodyProps) {
  const { release, pulls, phone, images: actions } = props;
  const track = release.steps.length > 0;
  const images = hasPublishImages(release);
  const notices = release.state !== 'released' && (hasReleaseNotice(release) || isVerifying(release));
  return (
    <>
      {track && <DetailSection title="Steps"><S1StepTrack steps={stepTrackOf(release.steps)} /></DetailSection>}
      {notices && <FlightNotices release={release} phone={phone} />}
      {versionEditable(release) && <ReleaseVersionPicker key={release.version} release={release} {...props.version} />}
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
  const { sentence, details } = splitDetails(release.lastError?.trim() || 'No reason was recorded');
  const detail = sentence.replace(/\.$/, '');
  const verify = release.publishPhase == null;
  const suffix = verify ? 'Nothing was published. Fix it and retry, or dismiss this cut.'
    : pastPublishPoint(release) ? 'Fix it and retry to finish publishing.' : 'Nothing was pushed. Fix it and retry, or dismiss this cut.';
  return (
    <>
      <Callout tone="destructive" icon="circle-alert" stacked={phone} title={verify ? 'Verify failed in the clean worktree' : 'Publish failed'} description={`${detail}. ${suffix}`} />
      {details !== null && (
        <details className="min-w-0 text-xs text-muted-foreground">
          <summary className="cursor-pointer">Technical details</summary>
          <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono">{details}</pre>
        </details>
      )}
    </>
  );
}

/** What a release in flight says about itself under its track: why it failed, its notices, or the clean-worktree check it is on. */
function FlightNotices({ release, phone }: { readonly release: Release; readonly phone: boolean }) {
  return (
    <>
      {release.state === 'held'
        ? <ReleaseFailed release={release} phone={phone} />
        : hasReleaseNotice(release) && <ReleaseNotices release={release} />}
      {isVerifying(release) && <p className="text-xs text-muted-foreground">Verifying in a clean worktree · your checkout is untouched<StepElapsed release={release} /></p>}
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

function ReleaseSlices({ slices, planError, count, embedded, onOpenSlice }: ReleaseDetailBodyProps & { readonly onOpenSlice: (sliceId: SliceId) => void }) {
  if (slices?.length) return <IncludedSlices slices={slices} onOpenSlice={onOpenSlice} />;
  const pad = !embedded && 'px-4 py-2';
  if (planError !== null) return <p role="alert" className={cn('small text-destructive', pad)}>{planError}</p>;
  if (slices === null) {
    return (
      <div role="status" aria-label="Loading slices" aria-busy="true" className={cn('flex flex-col gap-2', pad)}>
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  }
  return <p className={cn('text-[13px] text-muted-foreground', pad)}>{count ? 'Slice details unavailable.' : 'No slices recorded.'}</p>;
}

/** Every slice included in the release, its standalone quick tasks grouped after the milestones' slices. */
function IncludedSlices({ slices, onOpenSlice }: { readonly slices: readonly PlanSlice[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  const planned = slices.filter((slice) => slice.code !== undefined);
  const quick = slices.filter((slice) => slice.code === undefined);
  return (
    <>
      {planned.length > 0 && <SliceRows label="Included slices" slices={planned} onOpenSlice={onOpenSlice} />}
      {quick.length > 0 && (
        <FlatGroup label={QUICK_TASKS} count={tasksWord(quick.length)}>
          <SliceRows label={QUICK_TASKS} slices={quick} onOpenSlice={onOpenSlice} />
        </FlatGroup>
      )}
    </>
  );
}

/** Dense hairline rows that open the slice drawer. */
function SliceRows({ label, slices, onOpenSlice }: { readonly label: string; readonly slices: readonly PlanSlice[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <FlatList aria-label={label}>
      {slices.map((slice) => {
        const status = sliceStatusOf(slice);
        return (
          <FlatListRow key={slice.sliceId} data-slice={slice.sliceId}>
            <StatusRow
              tone={SLICE_STATUS_TONE[status.kind]}
              code={slice.code}
              title={plainTitle(slice.title)}
              workType={workTypeFromSlug(slice.workflowSlug)}
              onClick={() => onOpenSlice(slice.sliceId)}
            />
          </FlatListRow>
        );
      })}
    </FlatList>
  );
}

const sourceNote = (release: Release): string => {
  if (release.notesSource === 'owner') return 'edited by you';
  if (release.notesSource === 'deterministic') return "Relay's own summary";
  return release.notesModel == null ? 'drafted by Relay' : `drafted by ${release.notesModel}`;
};

function ReleaseNotesEditor({ release, phone, busy, notes }: ReleaseDetailBodyProps) {
  const segmentSize = phone ? 'touch' : 'sm';
  const { save, saving, draft, setDraft } = notes;
  const editable = editableBeforePublish(release);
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
