import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { messageOf } from '../transport/error';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button } from './relay/Button';
import { Callout, GroupLabel, Skeleton } from './relay/Extras';
import { Badge } from './relay/Badge';
import { Icon } from './relay/Icon';
import { Column, Spacer } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { EmptyState, Panel, PanelRow, StatusRow, StepTrack } from './relay/Panel';
import { StatusBadge, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { ChatMarkdown } from './ChatMarkdown';
import { ReleaseDiffDrawer } from './diff/ReleaseDiffDrawer';
import { CopyButton } from './CodeBlock';
import { ago } from './WorkBoard';
import { hasPublishImages, ReleasePublishPlan } from './ReleasePublishPlan';
import { ReleaseNotesEditor, TrainCard, milestoneLabel, slicesWord, type Train } from './release-train';
import { NoteForm, ReleaseNotices, hasReleaseNotice, milestoneName, pastPublishPoint, releaseStatusOf, stepTrackOf, useReleaseAction, type Release } from './release-parts';

/**
 * The Releases screen's three groups, calm by default: a release waiting on the owner is one attention `Callout`, one
 * still in flight a `Panel` with its step track, each shipped release one row of a single `Panel`. Everything else (the
 * included slices, the full notes, open pull requests) opens inline under `View details`, one release at a time. It
 * follows the `releases` view, so a decision shows once the engine has taken it, and reads the included slices from the
 * `plan` view the Work screen already follows.
 */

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
      {gates.length > 0 && <GroupLabel>{`Awaiting you · ${gates.length}`}</GroupLabel>}
      {gates.map((props) => <GateCard key={props.release.releaseId} {...props} />)}
      {inFlight.length > 0 && <GroupLabel>{`In flight · ${inFlight.length}`}</GroupLabel>}
      {/* keyed on the state too, so an action begun at one state (and its note or refusal) never carries into the next */}
      {inFlight.map((props) => <FlightCard key={`${props.release.releaseId}:${props.release.state}`} {...props} />)}
      {blocked && trainCard}
      {shipped.length > 0 && <GroupLabel>{`Shipped · ${shipped.length}`}</GroupLabel>}
      {shipped.length > 0 && <Panel>{shipped.map((props) => <ShippedRow key={props.release.releaseId} {...props} />)}</Panel>}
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

const detailsId = (release: Release): string => `release-details-${release.releaseId}`;
const summaryOf = (release: Release, slices: readonly PlanSlice[] | null): string => (slices === null ? releaseStatusOf(release).sub : `${slicesWord(slices.length)} · ${releaseStatusOf(release).sub}`);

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

type ButtonSize = 'sm' | 'md' | 'touch';

/** `Dismiss`, the one decision that is not a button: the `⋯` that ends a release's actions. */
function DismissMenu({ release, busy, size, phone, onDismiss }: { readonly release: Release; readonly busy: boolean; readonly size: ButtonSize; readonly phone: boolean; readonly onDismiss: () => void }) {
  return (
    <ActionMenu
      label="More release actions"
      size={size}
      // a Callout stretches its buttons on a phone; the menu stays a square
      {...(phone ? { className: 'flex-none!' } : {})}
      items={[{ id: 'dismiss', label: release.version === null ? 'Dismiss' : `Dismiss ${release.version}`, disabled: busy, onSelect: onDismiss }]}
    />
  );
}

function DetailsToggle({ release, open, size, onToggle }: Pick<DisclosureProps, 'release' | 'open' | 'onToggle'> & { readonly size: ButtonSize }) {
  return (
    <Button variant="ghost" size={size} iconRight={open ? 'chevron-down' : 'chevron-right'} aria-expanded={open} aria-controls={detailsId(release)} onClick={onToggle}>
      View details
    </Button>
  );
}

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

/** Keep the editor mounted while folded so a draft survives inspection of the publish plan. */
function NotesDisclosure({ children }: { readonly children: ReactNode }) {
  return (
    <details className="group/notes min-w-0 w-full">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-sm text-[13px] font-medium hover:text-primary focus-visible:outline-primary md:min-h-7 [&::-webkit-details-marker]:hidden">
        <Icon name="chevron-right" size={14} className="text-muted-foreground group-open/notes:rotate-90" />
        <span className="group-open/notes:hidden">Release notes</span>
        <span className="hidden group-open/notes:inline">Hide notes</span>
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  );
}

/** A release waiting on the owner: the one attention card, with the go-ahead, `Not yet` and a `⋯` for dismissing it. */
function GateCard({ projectId, release, slices, pulls, open, phone, onToggle }: DisclosureProps) {
  const { busy, error, decide } = useReleaseCalls(projectId, release);
  const [asking, setAsking] = useState(false);
  const [changes, setChanges] = useState(false);
  const status = releaseStatusOf(release);
  const size: ButtonSize = phone ? 'touch' : 'md';
  const toggle = (
    <div className="flex flex-wrap items-center gap-1">
      <DetailsToggle release={release} open={open} size={size} onToggle={onToggle} />
      <ChangesToggle open={changes} size={size} onToggle={() => setChanges((now) => !now)} />
    </div>
  );
  return (
    <Column gap={3}>
      <Callout
        tone="attention"
        icon="rocket"
        stacked={phone}
        title={milestoneName(release)}
        description={summaryOf(release, slices)}
        badges={<>{release.version !== null && <Badge>{release.version}</Badge>}<StatusBadge tone={status.tone}>{status.word}</StatusBadge></>}
        actions={
          <>
            <Button variant="primary" icon="rocket" size={size} disabled={busy} onClick={() => decide('go')}>{`Release ${release.version ?? 'it'}`}</Button>
            <Button variant="outline" size={size} disabled={busy || asking} onClick={() => setAsking(true)}>Not yet</Button>
            <DismissMenu release={release} busy={busy} size={size} phone={phone} onDismiss={() => decide('dismiss')} />
          </>
        }
        aside={toggle}
      >
        <Column gap={3}>
          {release.steps.length > 0 && <div className="overflow-x-auto"><StepTrack steps={stepTrackOf(release.steps)} /></div>}
          <ReleasePublishPlan projectId={projectId} release={release} />
          <NotesDisclosure><ReleaseNotesEditor projectId={projectId} release={release} /></NotesDisclosure>
        </Column>
      </Callout>
      {phone && toggle}
      {asking && (
        <NoteForm confirm="Hold it back" prompt="Why not yet (optional)" optional busy={busy} touch={phone} onCancel={() => setAsking(false)} onSend={(note) => {
          setAsking(false);
          decide('notYet', note);
        }} />
      )}
      {error !== null && <Failure message={error} />}
      {open && <Panel><PanelRow top><ReleaseDetails projectId={projectId} release={release} slices={slices} pulls={pulls} inCard /></PanelRow></Panel>}
      {changes && <Panel><PanelRow top><ReleaseDiffDrawer projectId={projectId} releaseId={release.releaseId} /></PanelRow></Panel>}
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

/** A release not waiting on the owner: being prepared or published, failed (with its retry), or held back at the gate. */
function FlightCard({ projectId, release, slices, pulls, open, phone, onToggle }: DisclosureProps) {
  const { busy, error, decide, retry } = useReleaseCalls(projectId, release);
  const [changes, setChanges] = useState(false);
  const status = releaseStatusOf(release);
  const size: ButtonSize = phone ? 'touch' : 'sm';
  return (
    <Panel tone={release.state === 'held' ? 'failed' : 'default'}>
      <StatusRow
        layout={phone ? 'stacked' : 'inline'}
        tone={status.tone}
        {...(release.version === null ? {} : { code: release.version })}
        title={milestoneName(release)}
        meta={summaryOf(release, slices)}
        cue={ago(release.updatedAt)}
        badge={<StatusBadge tone={status.tone} icon={false}>{status.word}</StatusBadge>}
      />
      {release.steps.length > 0 && (
        <PanelRow>
          <div className="min-w-0 flex-1 overflow-x-auto"><StepTrack steps={stepTrackOf(release.steps)} /></div>
        </PanelRow>
      )}
      <FlightNotices release={release} phone={phone} />
      {hasPublishImages(release) && <PanelRow top><ReleasePublishPlan projectId={projectId} release={release} /></PanelRow>}
      <PanelRow top><NotesDisclosure><ReleaseNotesEditor projectId={projectId} release={release} /></NotesDisclosure></PanelRow>
      <FlightActions release={release} busy={busy} size={size} open={open} onRetry={retry} onGo={() => decide('go')} onDismiss={() => decide('dismiss')} onAbort={() => decide('abort')} onToggle={onToggle} changes={changes} onChanges={() => setChanges((now) => !now)} />
      {error !== null && <PanelRow top><Failure message={error} /></PanelRow>}
      {open && <PanelRow top><ReleaseDetails projectId={projectId} release={release} slices={slices} pulls={pulls} inCard /></PanelRow>}
      {changes && <PanelRow top><ReleaseDiffDrawer projectId={projectId} releaseId={release.releaseId} /></PanelRow>}
    </Panel>
  );
}

interface FlightActionsProps extends Pick<DisclosureProps, 'release' | 'open' | 'onToggle'> {
  readonly busy: boolean;
  readonly size: ButtonSize;
  readonly onRetry: () => void;
  readonly onGo: () => void;
  readonly onDismiss: () => void;
  readonly onAbort: () => void;
  readonly changes: boolean;
  readonly onChanges: () => void;
}

/** What the owner can do about a release in flight: retry a failed one, abort one still being prepared, release one held back, dismiss either; details for all. */
function FlightActions({ release, busy, size, open, onRetry, onGo, onDismiss, onAbort, onToggle, changes, onChanges }: FlightActionsProps) {
  const failed = release.state === 'held';
  const heldBack = release.state === 'awaiting_gate';
  const preparing = release.state === 'pending' || release.state === 'running';
  const publishing = pastPublishPoint(release);
  return (
    <PanelRow className="flex-wrap">
      {failed && <Button variant="primary" size={size} disabled={busy} onClick={onRetry}>Retry</Button>}
      {preparing && <Button variant="danger" size={size} disabled={busy || publishing} onClick={onAbort}>Abort release</Button>}
      {heldBack && <Button variant="primary" icon="rocket" size={size} disabled={busy} onClick={onGo}>{`Release ${release.version ?? 'it'}`}</Button>}
      {(failed || heldBack) && !publishing && <DismissMenu release={release} busy={busy} size={size} phone={false} onDismiss={onDismiss} />}
      <Spacer />
      <ChangesToggle open={changes} size={size} onToggle={onChanges} />
      <DetailsToggle release={release} open={open} size={size} onToggle={onToggle} />
    </PanelRow>
  );
}

/** The slice count and age a shipped row ends with. */
function shippedCue(release: Release, slices: readonly PlanSlice[] | null): string {
  const count = release.sliceCount ?? slices?.length;
  const age = release.releasedAt === null ? null : ago(release.releasedAt);
  return [count === undefined ? null : slicesWord(count), age].filter((part) => part !== null).join(' · ');
}

/** The milestones this release finished, closed automatically; a train that finished none shows none. */
function closedMilestones(release: Release): readonly { readonly milestoneId: string | null; readonly code: string | null; readonly title: string }[] {
  if (release.milestones !== undefined) return release.milestones.filter((milestone) => milestone.released);
  return release.milestoneCode === null ? [] : [{ milestoneId: release.milestoneId, code: release.milestoneCode, title: release.milestoneTitle }];
}

/** A shipped row's short SHA and the milestone badges it closed. */
function ShippedMeta({ release }: { readonly release: Release }) {
  return (
    <>
      {release.commitId !== null && <code title={release.commitId} className="font-mono">{release.commitId.slice(0, 7)}</code>}
      {closedMilestones(release).map((milestone) => <Badge key={milestone.milestoneId} className="ml-1.5">{milestoneLabel(milestone)}</Badge>)}
    </>
  );
}

/** A shipped release as one row of the shipped panel, its details opening under it. */
function ShippedRow({ projectId, release, slices, pulls, open, phone, onToggle }: DisclosureProps) {
  const [changes, setChanges] = useState(false);
  return (
    <div className="min-w-0">
      <StatusRow
        layout={phone ? 'stacked' : 'inline'}
        tone="released"
        code={release.version ?? '—'}
        title={milestoneName(release)}
        meta={<ShippedMeta release={release} />}
        cue={shippedCue(release, slices)}
        {...(phone ? { badge: <StatusBadge tone="released" icon={false}>Released</StatusBadge> } : {})}
        actions={<Icon name="chevron-right" className={cn('text-muted-foreground transition-transform', open && 'rotate-90')} />}
        onClick={onToggle}
      />
      {open && (
        <PanelRow top className="flex-col items-stretch gap-3 border-t border-border">
          <ReleaseDetails projectId={projectId} release={release} slices={slices} pulls={pulls} />
          <div><ChangesToggle open={changes} size={phone ? 'touch' : 'sm'} onToggle={() => setChanges((now) => !now)} /></div>
          {changes && <ReleaseDiffDrawer projectId={projectId} releaseId={release.releaseId} />}
        </PanelRow>
      )}
    </div>
  );
}

interface ReleaseDetailsProps {
  readonly projectId: string;
  readonly release: Release;
  readonly slices: readonly PlanSlice[] | null;
  readonly pulls: Pulls;
  /** The release's step track and notes are already in its card. */
  readonly inCard?: boolean;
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
function ReleaseDetails({ projectId, release, slices, pulls, inCard = false }: ReleaseDetailsProps) {
  const notes = inCard ? '' : release.notes.trim();
  const track = !inCard && release.steps.length > 0;
  const included = slices !== null && slices.length > 0;
  const images = !inCard && hasPublishImages(release);
  const parts = [release.commitId !== null, images, track, included, notes !== '', pulls.error !== null, pulls.open.length > 0];
  return (
    <div id={detailsId(release)} role="region" aria-label={`${milestoneName(release)} details`} className="flex min-w-0 flex-1 flex-col gap-4 text-[13px] animate-in fade-in-0">
      {!parts.includes(true) && <p className="text-muted-foreground">No details recorded.</p>}
      {release.commitId !== null && <CommitLine commitId={release.commitId} />}
      {track && <div className="overflow-x-auto"><StepTrack steps={stepTrackOf(release.steps)} /></div>}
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
