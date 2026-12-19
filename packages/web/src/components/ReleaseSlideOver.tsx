import type { RpcOutput } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { Textarea } from '../ui/textarea';
import { Button } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { SegmentedControl } from './relay/SegmentedControl';
import { Sheet } from './relay/Templates';
import { Tabs } from './relay/Tabs';
import { plainTitle } from './display-subject';
import { S1StepTrack } from './StepTrack';
import { StatusIcon, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { ChatMarkdown } from './ChatMarkdown';
import { ReleaseDiffDrawer } from './diff/ReleaseDiffDrawer';
import { CopyButton } from './CodeBlock';
import { ago } from './WorkBoard';
import { hasPublishImages, PublishImages, type useImageDecisions } from './ReleasePublishPlan';
import { milestoneLabel, slicesWord } from './release-train';
import { ReleaseNotices, hasReleaseNotice, milestoneName, pastPublishPoint, releaseStatusOf, stepTrackOf, useReleaseAction, type Release } from './release-parts';

type PullRequest = RpcOutput<'release.pullRequests'>['open'][number];
export type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];
export type Pulls = { readonly open: readonly PullRequest[]; readonly error: string | null };

/** How many included slices the details list before folding the rest into `+ N more`. */
const INCLUDED_SHOWN = 8;

interface ReleaseSlideOverProps {
  readonly projectId: string;
  readonly release: Release;
  readonly slices: readonly PlanSlice[] | null;
  readonly count: number | undefined;
  readonly pulls: Pulls;
  readonly phone: boolean;
  readonly busy: boolean;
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
  const tabs = [
    { value: 'overview', label: 'Overview' },
    { value: 'slices', label: 'Slices', count: phone ? undefined : count },
    { value: 'notes', label: 'Notes' },
    { value: 'changes', label: 'Changes' },
  ];
  return (
    <Sheet open kind="inspector" onOpenChange={(open) => !open && onClose()}
      onCloseAutoFocus={(event) => {
        if (document.activeElement !== document.body) return;
        event.preventDefault();
        props.focusCard();
      }}
      className="tabular-nums wrap-anywhere max-md:h-[88dvh] [&>header>div]:items-start"
      breadcrumb={release.version === null ? 'Release' : `Release ${release.version}`}
      wrapTitle title={plainTitle(milestoneName(release))}
      badges={<ReleaseMetadata release={release} count={count} />}
      below={<Tabs variant={phone ? 'equal' : 'row'} items={tabs} value={tab} onValueChange={setTab} />}
      footer={release.state === 'released' ? null : <ReleaseFooter {...props} />}>
      <div className="flex min-w-0 flex-col gap-4 p-4 text-[13px] md:px-6">
        {tab === 'overview' && <Overview {...props} />}
        {tab === 'slices' && <ReleaseSlices {...props} />}
        {tab === 'notes' && <ReleaseNotesEditor {...props} />}
        {props.images.error !== null && <p role="alert" className="small text-destructive">Image update failed · {props.images.error}</p>}
        {props.notes.error !== null && <p role="alert" className="small text-destructive">{props.notes.error}</p>}
        {tab === 'changes' && <ReleaseDiffDrawer projectId={projectId} releaseId={release.releaseId} />}
      </div>
    </Sheet>
  );
}

function ReleaseMetadata({ release, count }: Pick<ReleaseSlideOverProps, 'release' | 'count'>) {
  const status = releaseStatusOf(release);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1"><StatusIcon tone={status.tone} size={14} />{status.word}</span>
      {count !== undefined && <span>{slicesWord(count)}</span>}
      {release.commitId !== null && <CommitLine commitId={release.commitId} />}
      <span>{ago(release.releasedAt ?? release.updatedAt)}</span>
    </div>
  );
}

function ReleaseFooter({ release, phone, busy, onAbort, footer }: ReleaseSlideOverProps) {
  const preparing = release.state === 'pending' || release.state === 'running';
  return (
    <>
      {preparing && <Button variant="danger" className="ml-auto max-md:w-full" size={phone ? 'touch' : 'md'} disabled={busy || pastPublishPoint(release)} onClick={onAbort}>Abort release</Button>}
      {footer}
    </>
  );
}

function Overview({ release, pulls, phone, images: actions }: ReleaseSlideOverProps) {
  const closed = (release.milestones ?? []).filter((milestone) => milestone.released).map(milestoneLabel);
  const track = release.steps.length > 0;
  const images = hasPublishImages(release);
  const notices = release.state !== 'released' && (hasReleaseNotice(release) || isVerifying(release));
  const empty = ![track, images, notices, closed.length, pulls.error, pulls.open.length].some(Boolean);
  return (
    <>
      {empty && <p className="text-muted-foreground">No details recorded.</p>}
      {track && <DetailSection title="Steps"><div className="overflow-x-auto"><S1StepTrack steps={stepTrackOf(release.steps)} /></div></DetailSection>}
      {notices && <FlightNotices release={release} phone={phone} />}
      {closed.length > 0 && <p>{closed.join(' · ')}</p>}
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
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <code title={commitId} className="font-mono text-foreground">{commitId.slice(0, 7)}</code>
      <CopyButton text={commitId} label="Copy commit SHA" />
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

function ReleaseSlices({ slices, planError, count }: ReleaseSlideOverProps) {
  if (slices?.length) return <IncludedSlices slices={slices} />;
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

/** The milestone's slices by work type; on a phone the type drops, so the title keeps its room. */
function IncludedSlices({ slices }: { readonly slices: readonly PlanSlice[] }) {
  const more = slices.length - INCLUDED_SHOWN;
  return (
    <ul aria-label="Included slices" className="flex flex-col gap-1.5">
      {slices.slice(0, INCLUDED_SHOWN).map((slice) => (
        <li key={slice.sliceId} className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate">{plainTitle(slice.title)}</span>
          <span className="max-sm:hidden"><WorkTypeLabel type={workTypeFromSlug(slice.workflowSlug)} /></span>
        </li>
      ))}
      {more > 0 && <li className="text-xs text-muted-foreground">{`+ ${more} more`}</li>}
    </ul>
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

export function useReleaseNotes() {
  const [draft, setDraft] = useState<string | null>(null);
  return { ...useReleaseAction(), draft, setDraft };
}

function ReleaseNotesEditor({ projectId, release, phone, notes }: ReleaseSlideOverProps) {
  const size = phone ? 'touch' : 'sm';
  const socket = useTransport();
  const { busy, run, draft, setDraft } = notes;
  const editable = notesEditable(release);
  const preview = !editable || draft === null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">Release notes <small className="text-muted-foreground">{`· ${sourceNote(release)}${editable ? ' · editable until you publish' : ''}`}</small></span>
        <span className="flex-1" />
        {editable && (
          <SegmentedControl aria-label="Notes mode" size={size} value={preview ? 'preview' : 'edit'}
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
              <Button size={size} variant="primary" disabled={busy || draft === release.notes} onClick={() => void run(() => socket.call('release.editNotes', { releaseId: release.releaseId, notes: draft }, projectId))}>Save notes</Button>
              <Button size={size} variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Discard</Button>
            </div>
          </>
        )}
    </div>
  );
}
