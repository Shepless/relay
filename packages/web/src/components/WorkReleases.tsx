import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { messageOf } from '../transport/error';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button, ButtonGroup } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { ItemCard } from './relay/ItemCard';
import { plainTitle } from './display-subject';
import { Column } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { S1StepTrack } from './StepTrack';
import { EmptyState, Panel, PanelRow } from './relay/Panel';
import { StatusIcon, type StatusTone, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { ChatMarkdown } from './ChatMarkdown';
import { ReleaseDiffDrawer } from './diff/ReleaseDiffDrawer';
import { CopyButton } from './CodeBlock';
import { ago } from './WorkBoard';
import { hasPublishImages, ReleasePublishPlan } from './ReleasePublishPlan';
import { NotesDisclosure, ReleaseNotesEditor, TrainCard, milestoneLabel, slicesWord, type Train } from './release-train';
import { NoteForm, ReleaseNotices, hasReleaseNotice, milestoneName, pastPublishPoint, releaseStatusOf, stepTrackOf, useReleaseAction, type Release } from './release-parts';

type PullRequest = RpcOutput<'release.pullRequests'>['open'][number];
type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];
type Pulls = { readonly open: readonly PullRequest[]; readonly error: string | null };

/** How many included slices the details list before folding the rest into `+ N more`. */
const INCLUDED_SHOWN = 8;
const NO_PULLS: Pulls = { open: [], error: null };

/** The open pull requests, read once and only when the project releases through them. */
function useOpenPullRequests(projectId: string): Pulls {
  const socket = useTransport();
  const [pulls, setPulls] = useState<Pulls>(NO_PULLS);
  useEffect(() => {
    let live = true;
    socket
      .call('release.settings', { op: 'get' }, projectId)
      .then(({ settings }) => (settings.pullRequests === true ? socket.call('release.pullRequests', {}, projectId) : null))
      .then((read) => live && setPulls({ open: read?.open ?? [], error: null }), (error: unknown) => live && setPulls({ open: [], error: `Open pull requests could not be read: ${messageOf(error)}` }));
    return () => void (live = false);
  }, [socket, projectId]);
  return pulls;
}

/** The plan's slices grouped by the release that shipped them and by milestone, or null until the plan has been read. */
interface PlanSlices { readonly byRelease: ReadonlyMap<string, readonly PlanSlice[]>; readonly byMilestone: ReadonlyMap<string, readonly PlanSlice[]> }

function useSlicesByRelease(projectId: string): ((release: Release) => readonly PlanSlice[] | null) | null {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  const grouped = useMemo((): PlanSlices | null => {
    if (plan === null) return null;
    const byRelease = new Map<string, PlanSlice[]>();
    for (const slice of plan.milestones.flatMap((milestone) => milestone.slices)) {
      if (slice.releaseId === null) continue;
      const shipped = byRelease.get(slice.releaseId);
      if (shipped === undefined) byRelease.set(slice.releaseId, [slice]);
      else shipped.push(slice);
    }
    return { byRelease, byMilestone: new Map(plan.milestones.map((milestone) => [milestone.milestoneId, milestone.slices])) };
  }, [plan]);
  // A combined release spans milestones and a reused milestone spans releases, so the slices that carry the release's id
  // are its own; only a release none has shipped yet (still in flight) falls back to its milestone's slices.
  return useMemo(() => (grouped === null ? null : (release: Release) => grouped.byRelease.get(release.releaseId) ?? (release.milestoneId === null ? undefined : grouped.byMilestone.get(release.milestoneId)) ?? null), [grouped]);
}

/** Keyed on the project, so nothing read for one project (its releases, its pull requests) shows under another. */
export function WorkReleases({ projectId }: { readonly projectId: string }) {
  return <ProjectReleases key={projectId} projectId={projectId} />;
}

/** A release the owner has not yet decided on: at the gate and not held back. */
const awaitsOwner = (release: Release): boolean => release.state === 'awaiting_gate' && !release.notYet;

/** The next train, only once it carries a slice. */
const trainOf = (train: Train | undefined): Train | null => (train !== undefined && train.slices.length > 0 ? train : null);

function ReleasesPending({ error }: { readonly error: string | null }) {
  if (error !== null) return <Failure message={error} />;
  return (
    <div role="status" aria-label="Loading releases" aria-busy="true" className="flex flex-col gap-3">
      <Skeleton className="h-3 w-28" />
      <Skeleton className="h-48 rounded-lg" />
      <Skeleton className="mt-1 h-3 w-20" />
      <Skeleton className="h-14 rounded-lg" />
    </div>
  );
}

/** The groups of the Releases screen, to go inside its `Page`. */
function ProjectReleases({ projectId }: { readonly projectId: string }) {
  const entry = useView({ name: 'releases', projectId });
  const value = useLastReady(entry);
  const pulls = useOpenPullRequests(projectId);
  const slicesOf = useSlicesByRelease(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const [openId, setOpenId] = useState<string | null>(null);
  if (value === null) return <ReleasesPending error={entry.status === 'error' ? entry.message : null} />;
  const prepared = value.releases.filter((release) => release.state !== 'released');
  const shipped = value.releases.filter((release) => release.state === 'released');
  const train = trainOf(value.train);
  if (prepared.length === 0 && shipped.length === 0 && train === null) {
    return <EmptyState size="page" icon="rocket" title="Nothing unreleased" description="Completed slices collect here once they land. Cut a release whenever the train is worth shipping; milestones don't have to finish first." />;
  }
  // the open pull requests belong to the newest release still in flight
  const disclosure = (release: Release, newest: boolean): DisclosureProps => ({
    projectId, release, phone,
    slices: slicesOf?.(release) ?? null,
    pulls: newest ? pulls : NO_PULLS,
    open: openId === release.releaseId,
    onToggle: () => setOpenId((current) => (current === release.releaseId ? null : release.releaseId)),
  });
  return (
    <ReleaseGroups
      projectId={projectId}
      train={train}
      latest={shipped[0]?.version ?? null}
      phone={phone}
      prepared={prepared.map((release, at) => disclosure(release, at === 0))}
      shipped={shipped.map((release) => disclosure(release, false))}
    />
  );
}

interface ReleaseGroupsProps {
  readonly projectId: string;
  readonly train: Train | null;
  /** The newest shipped version, the base the train's version picker bumps from. */
  readonly latest: string | null;
  readonly phone: boolean;
  readonly prepared: readonly DisclosureProps[];
  readonly shipped: readonly DisclosureProps[];
}

/** Gates first, then releases in flight, the next train (on top while nothing is prepared), then shipped history. */
function ReleaseGroups({ projectId, train, latest, phone, prepared, shipped }: ReleaseGroupsProps) {
  const gates = prepared.filter((props) => awaitsOwner(props.release));
  const inFlight = prepared.filter((props) => !awaitsOwner(props.release));
  const blocked = prepared.length > 0;
  const trainCard = train === null ? null : <TrainCard projectId={projectId} train={train} latest={latest} blocked={blocked} phone={phone} />;
  return (
    <Column gap={3} className="tabular-nums [overflow-wrap:anywhere]">
      {!blocked && trainCard}
      <ReleaseGroup name="Awaiting you" tone="needs_user" items={gates} />
      <ReleaseGroup name="In flight" tone="building" items={inFlight} />
      {blocked && trainCard}
      <ReleaseGroup name="Shipped" tone="released" items={shipped} />
    </Column>
  );
}

interface DisclosureProps {
  readonly projectId: string;
  readonly release: Release;
  /** The release's slices from the plan, or null until it is read or when the plan holds neither them nor the milestone. */
  readonly slices: readonly PlanSlice[] | null;
  readonly pulls: Pulls;
  readonly open: boolean;
  /** Touch layout: stacked rows, 44px buttons. */
  readonly phone: boolean;
  readonly onToggle: () => void;
}

function ReleaseGroup({ name, tone, items }: { readonly name: string; readonly tone: StatusTone; readonly items: readonly DisclosureProps[] }) {
  if (!items.length) return null;
  return (
    <section aria-label={name} className="flex min-w-0 flex-col gap-2">
      <h2 className="flex h-8 items-center gap-2 px-1 text-[13px] font-semibold">
        <StatusIcon tone={tone} size={14} animate={false} />
        {name}
        <span className="text-xs font-medium tabular-nums text-muted-foreground">{items.length}</span>
      </h2>
      {/* Reset pending decisions and errors when the release changes state. */}
      {items.map((props) => <ReleaseCard key={`${props.release.releaseId}:${props.release.state}`} {...props} />)}
    </section>
  );
}

/** The release decisions the owner can make, run one at a time; a refusal shows under the buttons. */
function useReleaseCalls(projectId: string, release: Release) {
  const socket = useTransport();
  const { busy, error, run } = useReleaseAction();
  const decide = (decision: 'go' | 'notYet' | 'dismiss' | 'abort', note = '') =>
    void run(() => socket.call('release.decide', { ...(release.milestoneId === null ? { releaseId: release.releaseId } : { milestoneId: release.milestoneId }), decision, ...(note === '' ? {} : { note }) }, projectId));
  // Retrying a milestone's release also retries its held slices; a train (no milestone) retries the release alone.
  const retry = () => void run(() => (release.milestoneId === null
    ? socket.call('release.decide', { releaseId: release.releaseId, decision: 'retry' }, projectId)
    : socket.call('pipeline.retry', { target: 'milestone', milestoneId: release.milestoneId }, projectId)));
  return { busy, error, decide, retry };
}

type ButtonSize = 'sm' | 'touch';

function ChangesToggle({ open, size, onToggle }: { readonly open: boolean; readonly size: ButtonSize; readonly onToggle: () => void }) {
  return <Button variant="ghost" size={size} icon="git-branch" aria-expanded={open} onClick={onToggle}>Changes</Button>;
}

/** Still in the pre-publish verify phase (not yet building, tagging, or pushing). */
const isVerifying = (release: Release): boolean => (release.state === 'pending' || release.state === 'running') && release.publishPhase == null;

/** The step the clean-worktree check is on, said once under the track. */
const verifyingLine = (release: Release): string => `Verifying in a clean worktree${release.commitId === null ? '' : ` of ${release.commitId.slice(0, 7)}`} · your checkout is untouched`;

function ReleaseFailed({ release, phone }: { readonly release: Release; readonly phone: boolean }) {
  const detail = release.lastError?.trim() || 'No reason was recorded';
  if (release.publishPhase == null) {
    return <Callout tone="destructive" icon="circle-alert" stacked={phone} title="Verify failed in the clean worktree" description={`${detail}. Nothing was published. Fix it and retry, or dismiss this cut.`} />;
  }
  const suffix = pastPublishPoint(release) ? 'Fix it and retry to finish publishing.' : 'Nothing was pushed. Fix it and retry, or dismiss this cut.';
  return <Callout tone="destructive" icon="circle-alert" stacked={phone} title="Publish failed" description={`${detail}. ${suffix}`} />;
}

const Failure = ({ message }: { readonly message: string }) => <p role="alert" className="small text-destructive">{message}</p>;

function decisions(release: Release, size: ButtonSize, calls: ReturnType<typeof useReleaseCalls>, asking: boolean, ask: () => void) {
  if (release.state !== 'awaiting_gate' && release.state !== 'held') return null;
  const { busy, decide, retry } = calls;
  return (
    <ButtonGroup stretch={size === 'touch'}>
      {release.state === 'held'
        ? <Button className="rounded-full" icon="refresh-cw" size={size} disabled={busy} onClick={retry}>Retry</Button>
        : <Button className="min-w-0 rounded-full max-md:px-2" variant="primary" icon="rocket" size={size} disabled={busy} onClick={() => decide('go')}>
            <span className="truncate">{`Release ${release.version ?? 'it'}`}</span>
          </Button>}
      {awaitsOwner(release) && <Button className="rounded-full max-md:flex-none! max-md:px-3" size={size} disabled={busy || asking} onClick={ask}>Not yet</Button>}
      {!pastPublishPoint(release) && (
        <ActionMenu label="More release actions" size={size} className="flex-none!"
          items={[{ id: 'dismiss', label: release.version === null ? 'Dismiss' : `Dismiss ${release.version}`, disabled: busy, onSelect: () => decide('dismiss') }]} />
      )}
    </ButtonGroup>
  );
}

function ReleaseCard(props: DisclosureProps) {
  const { projectId, release, slices, phone, open, onToggle } = props;
  const calls = useReleaseCalls(projectId, release);
  const [asking, setAsking] = useState(false);
  const status = releaseStatusOf(release);
  const count = release.sliceCount ?? slices?.length;
  const title = [release.version, plainTitle(milestoneName(release))].filter(Boolean).join(' · ');
  return (
    <Column>
      <div className={cn('min-w-0 rounded-lg border bg-card hover:bg-secondary', awaitsOwner(release) ? 'border-warning/20' : 'border-border', open && 'bg-selection')}>
        <ItemCard kind="release" expanded={open} indicator={<StatusIcon tone={status.tone} />} title={title}
          cue={ago(release.releasedAt ?? release.updatedAt)} onClick={onToggle}
          actions={decisions(release, phone ? 'touch' : 'sm', calls, asking, () => setAsking(true))}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground max-md:text-[13px]">
            {count !== undefined && <span>{slicesWord(count)}</span>}
            {release.commitId !== null && <code title={release.commitId}>{release.commitId.slice(0, 7)}</code>}
            <span>{status.word}</span>
          </div>
        </ItemCard>
      </div>
      {asking && (
        <NoteForm confirm="Hold it back" prompt="Why not yet (optional)" optional busy={calls.busy} touch={phone} onCancel={() => setAsking(false)} onSend={(note) => {
          setAsking(false);
          calls.decide('notYet', note);
        }} />
      )}
      {calls.error !== null && <Failure message={calls.error} />}
      <InlinePanels {...props} busy={calls.busy} onAbort={() => calls.decide('abort')} />
    </Column>
  );
}

/** What a release in flight says about itself under its track: why it failed, its notices, or the clean-worktree check it is on. */
function FlightNotices({ release, phone }: { readonly release: Release; readonly phone: boolean }) {
  return (
    <>
      {release.state === 'held'
        ? <PanelRow top><ReleaseFailed release={release} phone={phone} /></PanelRow>
        : hasReleaseNotice(release) && <PanelRow top className="flex-col items-start gap-1 text-[13px]"><ReleaseNotices release={release} /></PanelRow>}
      {isVerifying(release) && <PanelRow top className="text-xs text-muted-foreground">{verifyingLine(release)}</PanelRow>}
    </>
  );
}

function InlinePanels({ projectId, release, slices, pulls, open, phone, busy, onAbort }: DisclosureProps & { readonly busy: boolean; readonly onAbort: () => void }) {
  const [changes, setChanges] = useState(false);
  const shipped = release.state === 'released';
  const preparing = release.state === 'pending' || release.state === 'running';
  const size = phone ? 'touch' : 'sm';
  // Preserve unsaved notes across toggles. History and diffs only mount when requested.
  if (!open && shipped) return null;
  return (
    <Panel className={open ? '' : 'hidden'}>
      {!shipped && (
        <>
          <FlightNotices release={release} phone={phone} />
          <PanelRow top><ReleaseNotesEditor projectId={projectId} release={release} /></PanelRow>
        </>
      )}
      {open && <PanelRow top><ReleaseDetails projectId={projectId} release={release} slices={slices} pulls={pulls} /></PanelRow>}
      <PanelRow className="flex-wrap">
        {preparing && <Button variant="danger" size={size} disabled={busy || pastPublishPoint(release)} onClick={onAbort}>Abort release</Button>}
        <ChangesToggle open={changes} size={size} onToggle={() => setChanges((now) => !now)} />
      </PanelRow>
      {open && changes && <PanelRow top><ReleaseDiffDrawer projectId={projectId} releaseId={release.releaseId} /></PanelRow>}
    </Panel>
  );
}

interface ReleaseDetailsProps {
  readonly projectId: string;
  readonly release: Release;
  readonly slices: readonly PlanSlice[] | null;
  readonly pulls: Pulls;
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

/** Everything the summary leaves out: the commit, the step track, the included slices, the full notes and any open pull requests. */
function ReleaseDetails({ projectId, release, slices, pulls }: ReleaseDetailsProps) {
  const notes = release.state === 'released' ? release.notes.trim() : '';
  const track = release.steps.length > 0;
  const included = slices !== null && slices.length > 0;
  const images = hasPublishImages(release);
  const closed = (release.milestones ?? []).filter((milestone) => milestone.released).map(milestoneLabel);
  const parts = [closed.length > 0, release.commitId !== null, images, track, included, notes !== '', pulls.error !== null, pulls.open.length > 0];
  return (
    <div role="region" aria-label={`${milestoneName(release)} details`} className="flex min-w-0 flex-1 flex-col gap-4 text-[13px] animate-in fade-in-0">
      {!parts.includes(true) && <p className="text-muted-foreground">No details recorded.</p>}
      {release.commitId !== null && <CommitLine commitId={release.commitId} />}
      {closed.length > 0 && <p>{closed.join(' · ')}</p>}
      {track && <div className="overflow-x-auto"><S1StepTrack steps={stepTrackOf(release.steps)} /></div>}
      {images && <ReleasePublishPlan projectId={projectId} release={release} />}
      {included && <DetailSection title={`Included slices · ${slices.length}`}><IncludedSlices slices={slices} /></DetailSection>}
      {notes !== '' && <NotesDisclosure><ChatMarkdown text={notes} streaming={false} renderCard={() => null} /></NotesDisclosure>}
      <PullRequests pulls={pulls} />
    </div>
  );
}

/** The commit the release was cut from, shortened, with a copy of the whole SHA. */
function CommitLine({ commitId }: { readonly commitId: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      Commit<code title={commitId} className="font-mono text-foreground">{commitId.slice(0, 7)}</code>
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

/** The milestone's slices by work type; on a phone the type drops, so the title keeps its room. */
function IncludedSlices({ slices }: { readonly slices: readonly PlanSlice[] }) {
  const more = slices.length - INCLUDED_SHOWN;
  return (
    <ul aria-label="Included slices" className="flex flex-col gap-1.5">
      {slices.slice(0, INCLUDED_SHOWN).map((slice) => (
        <li key={slice.sliceId} className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate">{slice.title}</span>
          <span className="max-sm:hidden"><WorkTypeLabel type={workTypeFromSlug(slice.workflowSlug)} /></span>
        </li>
      ))}
      {more > 0 && <li className="text-xs text-muted-foreground">{`+ ${more} more`}</li>}
    </ul>
  );
}
