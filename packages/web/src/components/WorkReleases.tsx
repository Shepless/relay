import { sliceStatusOf } from '@relay-v3/contract';
import { useEffect, useMemo, useState } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { messageOf } from '../transport/error';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button, ButtonGroup } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { ItemCard } from './relay/ItemCard';
import { plainTitle } from './display-subject';
import { Column } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { EmptyState } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { ago } from './WorkBoard';
import { TrainCard, slicesWord, type Train } from './release-train';
import { NoteForm, milestoneName, pastPublishPoint, releaseStatusOf, useReleaseAction, type Release } from './release-parts';
import { ReleaseSlideOver, useReleaseNotes, type PlanSlice, type Pulls } from './ReleaseSlideOver';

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

interface PlanSlices {
  readonly byRelease: ReadonlyMap<string, readonly PlanSlice[]>;
  readonly availableByMilestone: ReadonlyMap<string, readonly PlanSlice[]>;
}

function usePlanSlices(projectId: string): PlanSlices | null {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  return useMemo(() => {
    if (plan === null) return null;
    const byRelease = new Map<string, PlanSlice[]>();
    const availableByMilestone = new Map<string, PlanSlice[]>();
    for (const milestone of plan.milestones) {
      const available: PlanSlice[] = [];
      for (const slice of milestone.slices) {
        if (slice.releaseId === null) {
          if (sliceStatusOf(slice).kind === 'merged') available.push(slice);
          continue;
        }
        const pinned = byRelease.get(slice.releaseId);
        if (pinned === undefined) byRelease.set(slice.releaseId, [slice]);
        else pinned.push(slice);
      }
      availableByMilestone.set(milestone.milestoneId, available);
    }
    return { byRelease, availableByMilestone };
  }, [plan]);
}

function releaseContents(release: Release, plan: PlanSlices | null) {
  const pinned = plan?.byRelease.get(release.releaseId) ?? null;
  const count = release.sliceCount ?? pinned?.length;
  // The releases view counts pins. Publishing an unpinned legacy milestone takes its available slices instead.
  if (release.state !== 'released' && release.milestoneId !== null && (count ?? 0) === 0) {
    const slices = plan?.availableByMilestone.get(release.milestoneId) ?? null;
    return { slices, count: slices?.length };
  }
  return { slices: pinned, count };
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
  const plan = usePlanSlices(projectId);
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
  const disclosure = (release: Release, newest: boolean): ReleaseCardProps => ({
    projectId, release, phone,
    ...releaseContents(release, plan),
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
  readonly prepared: readonly ReleaseCardProps[];
  readonly shipped: readonly ReleaseCardProps[];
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

interface ReleaseCardProps {
  readonly projectId: string;
  readonly release: Release;
  readonly count: number | undefined;
  readonly slices: readonly PlanSlice[] | null;
  readonly pulls: Pulls;
  readonly open: boolean;
  /** Touch layout: stacked rows, 44px buttons. */
  readonly phone: boolean;
  readonly onToggle: () => void;
}

function ReleaseGroup({ name, tone, items }: { readonly name: string; readonly tone: StatusTone; readonly items: readonly ReleaseCardProps[] }) {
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

const Failure = ({ message }: { readonly message: string }) => <p role="alert" className="small text-destructive">{message}</p>;

const hasDecisions = (release: Release) => release.state === 'awaiting_gate' || release.state === 'held';

function decisions(release: Release, size: 'sm' | 'md' | 'touch', calls: ReturnType<typeof useReleaseCalls>, asking: boolean, ask: () => void, drawer: boolean) {
  if (!hasDecisions(release)) return null;
  const { busy, decide, retry } = calls;
  return (
    <ButtonGroup stretch={size === 'touch'} className={cn(drawer && 'w-full flex-row-reverse')}>
      {release.state === 'held'
        ? <Button className="rounded-full" variant={drawer ? 'primary' : 'outline'} icon="refresh-cw" size={size} disabled={busy} onClick={retry}>Retry</Button>
        : <Button className="min-w-0 rounded-full max-md:px-2" variant="primary" icon="rocket" size={size} disabled={busy} onClick={() => decide('go')}>
            <span className="truncate">{`Release ${release.version ?? 'it'}`}</span>
          </Button>}
      {awaitsOwner(release) && <Button className={cn('rounded-full max-md:px-3', !drawer && 'max-md:flex-none!')} size={size} disabled={busy || asking} onClick={ask}>Not yet</Button>}
      {!pastPublishPoint(release) && (
        <ActionMenu label="More release actions" size={size} className={cn('flex-none!', drawer && 'mr-auto')}
          items={[{ id: 'dismiss', label: release.version === null ? 'Dismiss' : `Dismiss ${release.version}`, disabled: busy, onSelect: () => decide('dismiss') }]} />
      )}
    </ButtonGroup>
  );
}

function ReleaseCard(props: ReleaseCardProps) {
  const { projectId, release, count, phone, open, onToggle } = props;
  const notes = useReleaseNotes();
  const calls = useReleaseCalls(projectId, release);
  const [asking, setAsking] = useState(false);
  const status = releaseStatusOf(release);
  const title = [release.version, plainTitle(milestoneName(release))].filter(Boolean).join(' · ');
  const controls = (drawer: boolean) => decisions(release, phone ? 'touch' : drawer ? 'md' : 'sm', calls, asking, () => setAsking(true), drawer);
  const feedback = (
    <>
      {asking && (
        <NoteForm confirm="Hold it back" prompt="Why not yet (optional)" optional busy={calls.busy} touch={phone} onCancel={() => setAsking(false)} onSend={(note) => {
          setAsking(false);
          calls.decide('notYet', note);
        }} />
      )}
      {calls.error !== null && <Failure message={calls.error} />}
    </>
  );
  return (
    <Column>
      <div className={cn('min-w-0 rounded-lg border bg-card hover:bg-secondary', awaitsOwner(release) ? 'border-warning/20' : 'border-border', open && 'bg-selection')}>
        <ItemCard kind="release" expanded={open} indicator={<StatusIcon tone={status.tone} />} title={title}
          cue={ago(release.releasedAt ?? release.updatedAt)} onClick={onToggle}
          actions={controls(false)}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground max-md:text-[13px]">
            {count !== undefined && <span>{slicesWord(count)}</span>}
            {release.commitId !== null && <code title={release.commitId}>{release.commitId.slice(0, 7)}</code>}
            <span>{status.word}</span>
          </div>
        </ItemCard>
      </div>
      {open ? (
        <ReleaseSlideOver {...props} notes={notes} busy={calls.busy} onAbort={() => calls.decide('abort')} onClose={onToggle}
          footer={<>{!asking && controls(true)}{feedback}</>} />
      ) : feedback}
    </Column>
  );
}
