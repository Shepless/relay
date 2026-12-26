import { sliceStatusOf } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import { Store, useStore } from '../transport/store';
import { messageOf } from '../transport/error';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button, ButtonGroup } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { plainTitle } from './display-subject';
import { ActionMenu } from './relay/Menu';
import { DrillPage, MobileBody } from './relay/Mobile';
import { EmptyState, FlatGroup, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { MasterDetail, Rail, RailItem, RailLabel } from './relay/Templates';
import { ago } from './work-index';
import { shownMilestoneCode } from './MilestoneParts';
import { NextTrainBody, NextTrainCutButton, NextTrainHeader, slicesWord, trainTitle, trainGroups, useTrainCut, type Train } from './release-train';
import { NoteForm, milestoneName, pastPublishPoint, publishPhaseText, releaseStatusOf, runReleaseAction, type ReleaseActionState, type Release } from './release-parts';
import { useImageDecisions } from './ReleasePublishPlan';
import type { VersionController } from './ReleaseVersionPicker';
import { ReleaseDetailBody, ReleaseDetailHeader, ReleaseDetailTabs, releaseShortTitle, type PlanSlice, type Pulls } from './ReleaseDetail';

const NO_PULLS: Pulls = { open: [], error: null };

/** The open pull requests, read once and only when the project delivers slices or lands milestones through them. */
function useOpenPullRequests(projectId: string): Pulls {
  const socket = useTransport();
  const [pulls, setPulls] = useState<Pulls>(NO_PULLS);
  useEffect(() => {
    let live = true;
    socket
      .call('release.settings', { op: 'get' }, projectId)
      .then(({ settings }) => (settings.pullRequests === true || settings.milestoneMergeMode === 'pull_request' ? socket.call('release.pullRequests', {}, projectId) : null))
      .then((read) => live && setPulls({ open: read?.open ?? [], error: null }), (error: unknown) => live && setPulls({ open: [], error: `Open pull requests could not be read: ${messageOf(error)}` }));
    return () => void (live = false);
  }, [socket, projectId]);
  return pulls;
}

interface PlanSlices {
  readonly byRelease: ReadonlyMap<string, readonly PlanSlice[]>;
  readonly availableByMilestone: ReadonlyMap<string, readonly PlanSlice[]>;
  /** Every slice's roadmap code by slice id, so the next train shows the same codes its release will. */
  readonly codes: ReadonlyMap<string, string>;
}

function usePlanSlices(projectId: string) {
  const entry = useView({ name: 'plan', projectId });
  const plan = useLastReady(entry);
  const index = useMemo((): PlanSlices | null => {
    if (plan === null) return null;
    const byRelease = new Map<string, PlanSlice[]>();
    const availableByMilestone = new Map<string, PlanSlice[]>();
    const codes = new Map<string, string>();
    for (const milestone of plan.milestones) {
      const milestoneCode = shownMilestoneCode(milestone);
      const available: PlanSlice[] = [];
      milestone.slices.forEach((slice, at) => {
        const rank = String(at + 1).padStart(2, '0');
        const code = milestoneCode === null ? rank : `${milestoneCode} · ${rank}`;
        const enriched: PlanSlice = { ...slice, code };
        codes.set(slice.sliceId, code);
        if (slice.releaseId === null) {
          if (sliceStatusOf(slice).kind === 'merged') available.push(enriched);
          return;
        }
        const pinned = byRelease.get(slice.releaseId);
        if (pinned === undefined) byRelease.set(slice.releaseId, [enriched]);
        else pinned.push(enriched);
      });
      availableByMilestone.set(milestone.milestoneId, available);
    }
    return { byRelease, availableByMilestone, codes };
  }, [plan]);
  return { index, error: entry.status === 'error' ? entry.message : null };
}

/** The version picker's state over the release's one action at a time: its refusal shows beside it. */
const versionOf = (calls: Calls, latest: string | null): VersionController => ({
  latest, busy: calls.busy, saving: calls.pending === 'version', error: calls.action === 'version' ? calls.error : null, onSet: calls.setVersion,
});

/** A release's standalone quick tasks as rows: the plan holds only milestones' slices, so the release itself names them. */
export const quickSlicesOf = (release: Release): PlanSlice[] => (release.quickTasks ?? []).map((task) => ({
  ...task, hold: null, nextRetryAt: null, currentStep: null, releaseId: release.releaseId, deps: [],
}));

function releaseContents(release: Release, plan: PlanSlices | null) {
  if (plan === null) return { slices: null, count: release.sliceCount };
  const pinned = plan.byRelease.get(release.releaseId) ?? [];
  const count = release.sliceCount ?? pinned.length;
  // The releases view counts pins. Publishing an unpinned legacy milestone takes its available slices instead.
  if (release.state !== 'released' && release.milestoneId !== null && count === 0) {
    const slices = plan.availableByMilestone.get(release.milestoneId) ?? [];
    return { slices, count: slices.length };
  }
  return { slices: [...pinned, ...quickSlicesOf(release)], count };
}

interface ReleasesProps {
  readonly projectId: string;
  readonly header?: (branch: string | null) => ReactNode;
}

/** Keyed on the project, so nothing read for one project (its releases, its pull requests) shows under another. */
export function WorkReleases(props: ReleasesProps) {
  return <ProjectReleases key={props.projectId} {...props} />;
}

/** A release the owner has not yet decided on: at the gate and not held back. */
const awaitsOwner = (release: Release): boolean => release.state === 'awaiting_gate' && !release.notYet;

/** The next train, only once it carries a slice. */
const trainOf = (train: Train | undefined): Train | null => (train !== undefined && train.slices.length > 0 ? train : null);

function RowSkeleton({ title, meta }: { readonly title: string; readonly meta: string }) {
  return (
    <div className="flex min-h-11 items-center gap-3 px-4 py-2 md:min-h-9 md:px-3">
      <Skeleton className="size-4 shrink-0 rounded-full" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Skeleton className={cn('h-3.5', title)} />
        <Skeleton className={cn('h-2.5', meta)} />
      </div>
    </div>
  );
}

function ReleasesPending() {
  return (
    <div role="status" aria-label="Loading releases" aria-busy="true" className="flex min-h-0 flex-1 flex-col overflow-y-auto md:px-6 md:py-2">
      <FlatGroup label="Awaiting you">
        <FlatList>
          <FlatListRow><RowSkeleton title="w-[62%]" meta="w-[38%]" /></FlatListRow>
        </FlatList>
      </FlatGroup>
      <FlatGroup label="Shipped">
        <FlatList>
          <FlatListRow><RowSkeleton title="w-[54%]" meta="w-[30%]" /></FlatListRow>
          <FlatListRow><RowSkeleton title="w-[48%]" meta="w-[26%]" /></FlatListRow>
        </FlatList>
      </FlatGroup>
    </div>
  );
}

type Selection =
  | { readonly kind: 'release'; readonly release: Release }
  | { readonly kind: 'next'; readonly train: Train };

/** The `?release=` value naming a selection. */
const selectionId = (selection: Selection | null): string | null =>
  selection === null ? null : selection.kind === 'next' ? 'next' : selection.release.releaseId;

function resolveSelection(
  requested: string | null,
  gates: readonly Release[],
  inFlight: readonly Release[],
  train: Train | null,
  shipped: readonly Release[],
  phone: boolean,
): Selection | null {
  if (requested === 'next' && train !== null) return { kind: 'next', train };
  if (requested !== null && requested !== 'next') {
    const found = [...gates, ...inFlight, ...shipped].find((release) => release.releaseId === requested);
    if (found !== undefined) return { kind: 'release', release: found };
  }
  if (phone) return null;
  const first = gates[0] ?? inFlight[0];
  if (first !== undefined) return { kind: 'release', release: first };
  if (train !== null) return { kind: 'next', train };
  return shipped[0] !== undefined ? { kind: 'release', release: shipped[0] } : null;
}

function ReleasesStateNotice({ error, onRetry, header, branch }: {
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly header?: ((branch: string | null) => ReactNode) | undefined;
  readonly branch: string | null;
}) {
  return (
    <>
      {header?.(branch)}
      {error !== null ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <EmptyState tone="error" icon="circle-alert" title="Releases could not be read" description={error} action={<Button variant="primary" onClick={onRetry}>Try again</Button>} />
        </div>
      ) : (
        <ReleasesPending />
      )}
    </>
  );
}

function partitionReleases(releases: readonly Release[], rawTrain: Train | undefined) {
  const prepared = releases.filter((release) => release.state !== 'released');
  const shipped = releases.filter((release) => release.state === 'released');
  const gates = prepared.filter(awaitsOwner);
  const inFlight = prepared.filter((release) => !awaitsOwner(release));
  const train = trainOf(rawTrain);
  const empty = prepared.length === 0 && shipped.length === 0 && train === null;
  return { prepared, shipped, gates, inFlight, train, empty };
}

/** The Releases screen: desktop MasterDetail or mobile flat list + URL-backed DrillPage push pages. */
function ProjectReleases({ projectId, header }: ReleasesProps) {
  const ref = useMemo(() => ({ name: 'releases', projectId }) as const, [projectId]);
  const entry = useView(ref);
  const retry = useRetryView(ref);
  const value = useLastReady(entry);
  const pulls = useOpenPullRequests(projectId);
  const plan = usePlanSlices(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const requested = useLocation().params.get('release');
  const gatesStore = useReleaseGates(value?.releases);
  const error = entry.status === 'error' ? entry.message : null;
  const branch = value?.train?.targetBranch ?? null;

  if (value === null) return <ReleasesStateNotice error={error} onRetry={retry} header={header} branch={branch} />;
  return (
    <LoadedReleases
      projectId={projectId}
      header={header}
      branch={branch}
      releases={value.releases}
      rawTrain={value.train}
      requested={requested}
      phone={phone}
      plan={plan.index}
      planError={plan.error}
      pulls={pulls}
      gatesStore={gatesStore}
    />
  );
}

function LoadedReleases({ projectId, header, branch, releases, rawTrain, requested, phone, plan, planError, pulls, gatesStore }: {
  readonly projectId: string;
  readonly header?: ((branch: string | null) => ReactNode) | undefined;
  readonly branch: string | null;
  readonly releases: readonly Release[];
  readonly rawTrain: Train | undefined;
  readonly requested: string | null;
  readonly phone: boolean;
  readonly plan: PlanSlices | null;
  readonly planError: string | null;
  readonly pulls: Pulls;
  readonly gatesStore: ReadonlyMap<string, Store<Gate>>;
}) {
  const { prepared, shipped, gates, inFlight, train, empty } = partitionReleases(releases, rawTrain);
  const selection = resolveSelection(requested, gates, inFlight, train, shipped, phone);
  const shownId = selectionId(selection) ?? undefined;
  // A link to a release that has since gone (dismissed, or a train already cut) is rewritten to what is shown, so reloads match.
  useEffect(() => {
    if (requested !== null && requested !== shownId) navigate(projectHref(projectId, 'releases', { release: shownId }), { replace: true });
  }, [projectId, requested, shownId]);
  if (empty) {
    return (
      <>
        {header?.(branch)}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <EmptyState size="page" icon="rocket" title="Nothing unreleased" description="Completed slices collect here once they land. Cut a release whenever the train is worth shipping; milestones don't have to finish first." />
        </div>
      </>
    );
  }
  const view: ReleasesViewProps = {
    projectId, gates, inFlight, shipped, train, blocked: prepared.length > 0, latest: shipped[0]?.version ?? null,
    phone, backTo: projectHref(projectId, 'releases'), plan, planError, pulls,
    firstActiveId: prepared[0]?.releaseId ?? null, gatesStore, selection,
    onChoose: (target) => navigate(projectHref(projectId, 'releases', { release: target }), { replace: !phone }),
  };
  return (
    <>
      {(!phone || selection === null) && header?.(branch)}
      {phone ? <MobileReleases {...view} /> : <DesktopReleases {...view} />}
    </>
  );
}

interface ReleasesViewProps {
  readonly projectId: string;
  readonly gates: readonly Release[];
  readonly inFlight: readonly Release[];
  readonly shipped: readonly Release[];
  readonly train: Train | null;
  readonly blocked: boolean;
  readonly latest: string | null;
  readonly phone: boolean;
  readonly backTo: string;
  readonly plan: PlanSlices | null;
  readonly planError: string | null;
  readonly pulls: Pulls;
  readonly firstActiveId: string | null;
  readonly gatesStore: ReadonlyMap<string, Store<Gate>>;
  readonly selection: Selection | null;
  readonly onChoose: (target: string) => void;
}

function DesktopRail({ gates, inFlight, shipped, train, blocked, plan, selectedId, onChoose }: {
  readonly gates: readonly Release[];
  readonly inFlight: readonly Release[];
  readonly shipped: readonly Release[];
  readonly train: Train | null;
  readonly blocked: boolean;
  readonly plan: PlanSlices | null;
  readonly selectedId: string | null;
  readonly onChoose: (target: string) => void;
}) {
  const totalCount = gates.length + inFlight.length + shipped.length + (train === null ? 0 : 1);
  return (
    <Rail label="Releases" count={totalCount}>
      {!blocked && train !== null && <TrainRailGroup train={train} blocked={false} selected={selectedId === 'next'} onSelect={() => onChoose('next')} />}
      <ReleaseRailGroup name="Awaiting you" tone="needs_user" items={gates} plan={plan} selectedId={selectedId} onSelect={onChoose} />
      <ReleaseRailGroup name="In flight" tone="building" items={inFlight} plan={plan} selectedId={selectedId} onSelect={onChoose} />
      {blocked && train !== null && <TrainRailGroup train={train} blocked selected={selectedId === 'next'} onSelect={() => onChoose('next')} />}
      <ReleaseRailGroup name="Shipped" tone="released" items={shipped} plan={plan} selectedId={selectedId} onSelect={onChoose} shipped />
    </Rail>
  );
}

function DesktopReleases(props: ReleasesViewProps) {
  const { projectId, gates, inFlight, shipped, train, blocked, latest, selection, plan, planError, pulls, firstActiveId, gatesStore, onChoose } = props;
  const selectedId = selectionId(selection);
  const trainCut = useTrainCut(projectId, latest, train);
  const rail = <DesktopRail gates={gates} inFlight={inFlight} shipped={shipped} train={train} blocked={blocked} plan={plan} selectedId={selectedId} onChoose={onChoose} />;
  if (selection?.kind === 'next') {
    return (
      <MasterDetail rail={rail} detailHeader={<NextTrainHeader train={selection.train} blocked={blocked} embedded cut={trainCut} />}>
        <NextTrainBody train={selection.train} blocked={blocked} embedded codes={plan?.codes ?? null} cut={trainCut} />
      </MasterDetail>
    );
  }
  if (selection?.kind === 'release') {
    const release = selection.release;
    const contents = releaseContents(release, plan);
    return (
      <DesktopReleaseDetail
        key={release.releaseId}
        projectId={projectId}
        rail={rail}
        release={release}
        slices={contents.slices}
        count={contents.count}
        pulls={release.releaseId === firstActiveId ? pulls : NO_PULLS}
        planError={planError}
        gate={gatesStore.get(gateKey(release))!}
        latest={latest}
        onPin={() => navigate(projectHref(projectId, 'releases', { release: release.releaseId }), { replace: true })}
      />
    );
  }
  return <MasterDetail rail={rail}>{null}</MasterDetail>;
}

function DesktopReleaseDetail({ projectId, rail, release, slices, count, pulls, planError, gate, latest, onPin }: {
  readonly projectId: string;
  readonly rail: ReactNode;
  readonly release: Release;
  readonly slices: readonly PlanSlice[] | null;
  readonly count: number | undefined;
  readonly pulls: Pulls;
  readonly planError: string | null;
  readonly gate: Store<Gate>;
  readonly latest: string | null;
  readonly onPin: () => void;
}) {
  const [tab, setTab] = useState('overview');
  const calls = useReleaseCalls(projectId, release, gate);
  const images = useImageDecisions(projectId, release, {
    busy: calls.busy, error: calls.image ? calls.error : null, reprobing: calls.pending === 'reprobe', run: calls.run,
  });
  const notes = { save: calls.saveNotes, saving: calls.pending === 'notes', draft: calls.notesDraft, setDraft: calls.setNotesDraft };
  const handleTabChange = (next: string) => {
    onPin();
    setTab(next);
  };
  const preparing = release.state === 'pending' || release.state === 'running';
  const actions = release.state === 'released' ? null : (
    <>
      {preparing && (
        <Button variant="danger" size="sm" loading={calls.pending === 'abort'} disabled={calls.busy || pastPublishPoint(release)} onClick={() => calls.decide('abort')}>
          Abort release
        </Button>
      )}
      {decisions(release, 'sm', false, calls, true)}
    </>
  );
  return (
    <MasterDetail
      rail={rail}
      detailHeader={
        <>
          <ReleaseDetailHeader release={release} count={count} actions={actions} embedded />
          <Feedback calls={calls} />
          <ReleaseDetailTabs tab={tab} count={count} phone={false} embedded onTabChange={handleTabChange} />
        </>
      }
    >
      <ReleaseDetailBody
        projectId={projectId}
        release={release}
        tab={tab}
        slices={slices}
        count={count}
        pulls={pulls}
        phone={false}
        busy={calls.busy}
        notes={notes}
        version={versionOf(calls, latest)}
        images={images}
        planError={planError}
        embedded
      />
    </MasterDetail>
  );
}

function MobileReleases(props: ReleasesViewProps) {
  const { projectId, gates, inFlight, shipped, train, blocked, latest, selection, backTo, plan, planError, pulls, firstActiveId, gatesStore, onChoose } = props;
  const trainCut = useTrainCut(projectId, latest, train);
  if (selection?.kind === 'next') {
    return (
      <DrillPage
        flush
        title="Next train"
        backLabel="Releases"
        backTo={backTo}
        meta={<span className="text-xs tabular-nums text-muted-foreground">{slicesWord(selection.train.slices.length)}</span>}
        header={<NextTrainHeader train={selection.train} blocked={blocked} cut={trainCut} />}
        footer={<NextTrainCutButton blocked={blocked} cut={trainCut} size="md" />}
      >
        <NextTrainBody train={selection.train} blocked={blocked} codes={plan?.codes ?? null} cut={trainCut} />
      </DrillPage>
    );
  }
  if (selection?.kind === 'release') {
    const release = selection.release;
    const contents = releaseContents(release, plan);
    return (
      <MobileReleaseDetail
        key={release.releaseId}
        projectId={projectId}
        backTo={backTo}
        release={release}
        slices={contents.slices}
        count={contents.count}
        pulls={release.releaseId === firstActiveId ? pulls : NO_PULLS}
        planError={planError}
        gate={gatesStore.get(gateKey(release))!}
        latest={latest}
      />
    );
  }
  return (
    <MobileBody flush>
      <div className="flex min-w-0 flex-col pb-4 tabular-nums">
        {!blocked && train !== null && <TrainFlatGroup train={train} blocked={false} onSelect={() => onChoose('next')} />}
        <ReleaseFlatGroup name="Awaiting you" tone="needs_user" items={gates} plan={plan} onSelect={onChoose} />
        <ReleaseFlatGroup name="In flight" tone="building" items={inFlight} plan={plan} onSelect={onChoose} />
        {blocked && train !== null && <TrainFlatGroup train={train} blocked onSelect={() => onChoose('next')} />}
        <ReleaseFlatGroup name="Shipped" tone="released" items={shipped} plan={plan} onSelect={onChoose} shipped />
      </div>
    </MobileBody>
  );
}

function MobileReleaseFooter({ release, calls }: { readonly release: Release; readonly calls: Calls }) {
  const preparing = release.state === 'pending' || release.state === 'running';
  if (release.state === 'released') return null;
  if (!preparing && !(calls.draft === null && hasDecisions(release))) return null;
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      {preparing && (
        <Button variant="danger" className="flex-1" size="md" loading={calls.pending === 'abort'} disabled={calls.busy || pastPublishPoint(release)} onClick={() => calls.decide('abort')}>
          Abort release
        </Button>
      )}
      {calls.draft === null && decisions(release, 'md', true, calls, true)}
    </div>
  );
}

function MobileReleaseDetail({ projectId, backTo, release, slices, count, pulls, planError, gate, latest }: {
  readonly projectId: string;
  readonly backTo: string;
  readonly release: Release;
  readonly slices: readonly PlanSlice[] | null;
  readonly count: number | undefined;
  readonly pulls: Pulls;
  readonly planError: string | null;
  readonly gate: Store<Gate>;
  readonly latest: string | null;
}) {
  const [tab, setTab] = useState('overview');
  const calls = useReleaseCalls(projectId, release, gate);
  const images = useImageDecisions(projectId, release, {
    busy: calls.busy, error: calls.image ? calls.error : null, reprobing: calls.pending === 'reprobe', run: calls.run,
  });
  const notes = { save: calls.saveNotes, saving: calls.pending === 'notes', draft: calls.notesDraft, setDraft: calls.setNotesDraft };
  const showFeedback = calls.draft !== null || (calls.error !== null && !calls.image && calls.action !== 'version');
  return (
    <DrillPage
      flush
      title={releaseShortTitle(release)}
      backLabel="Releases"
      backTo={backTo}
      header={
        <>
          <ReleaseDetailHeader release={release} count={count} />
          {showFeedback && <div className="px-4 pb-3"><Feedback calls={calls} /></div>}
        </>
      }
      below={<ReleaseDetailTabs tab={tab} count={count} phone onTabChange={setTab} />}
      footer={<MobileReleaseFooter release={release} calls={calls} />}
    >
      <ReleaseDetailBody
        projectId={projectId}
        release={release}
        tab={tab}
        slices={slices}
        count={count}
        pulls={pulls}
        phone
        busy={calls.busy}
        notes={notes}
        version={versionOf(calls, latest)}
        images={images}
        planError={planError}
      />
    </DrillPage>
  );
}

function GroupHeading({ name, tone, icon, count }: {
  readonly name: string;
  readonly tone?: StatusTone;
  readonly icon?: 'clock' | 'rocket';
  readonly count: number;
}) {
  return (
    <span className="flex items-center gap-2">
      {tone ? <StatusIcon tone={tone} size={14} animate={false} /> : <Icon name={icon ?? 'clock'} size={14} className="text-muted-foreground" />}
      <span>{name}</span>
      <span className="text-xs font-medium tabular-nums text-muted-foreground">{count}</span>
    </span>
  );
}

function TrainRailGroup({ train, blocked, selected, onSelect }: {
  readonly train: Train;
  readonly blocked: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const count = train.slices.length;
  return (
    <>
      <RailLabel><GroupHeading name="Next train" icon={blocked ? 'clock' : 'rocket'} count={count} /></RailLabel>
      <RailItem selected={selected} onClick={onSelect}>
        <span data-train="next" className="flex min-w-0 flex-1 items-start gap-2.5 tabular-nums">
          <Icon name={blocked ? 'clock' : 'rocket'} size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="label truncate">{trainTitle(count, blocked)}</span>
            <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              {!blocked && <span>{slicesWord(count)}</span>}
              {trainGroups(train).map((group) => <span key={group.key}>{group.chip}</span>)}
            </span>
          </span>
        </span>
      </RailItem>
    </>
  );
}

function TrainFlatGroup({ train, blocked, onSelect }: {
  readonly train: Train;
  readonly blocked: boolean;
  readonly onSelect: () => void;
}) {
  const count = train.slices.length;
  const meta = blocked
    ? 'Landed after the open release was cut'
    : trainGroups(train).map((group) => group.chip).join(' · ');
  return (
    <FlatGroup label="Next train" icon={blocked ? 'clock' : 'rocket'} count={count}>
      <FlatList aria-label="Next train">
        <FlatListRow data-train="next">
          <StatusRow
            icon={blocked ? 'clock' : 'rocket'}
            title={trainTitle(count, blocked)}
            meta={meta || undefined}
            cue={!blocked ? slicesWord(count) : undefined}
            onClick={onSelect}
          />
        </FlatListRow>
      </FlatList>
    </FlatGroup>
  );
}

function releaseCue(release: Release): { readonly text: string; readonly failed: boolean } | null {
  const phase = publishPhaseText(release);
  if (phase !== null) return { text: phase, failed: false };
  const status = releaseStatusOf(release);
  if (status.tone === 'failed') return { text: status.word, failed: true };
  if (status.tone === 'held') return { text: status.word, failed: false };
  return null;
}

function ReleaseRailGroup({ name, tone, items, plan, selectedId, onSelect, shipped = false }: {
  readonly name: string;
  readonly tone: StatusTone;
  readonly items: readonly Release[];
  readonly plan: PlanSlices | null;
  readonly selectedId: string | null;
  readonly onSelect: (releaseId: string) => void;
  readonly shipped?: boolean;
}) {
  if (!items.length) return null;
  return (
    <>
      <RailLabel><GroupHeading name={name} tone={tone} count={items.length} /></RailLabel>
      {items.map((release) => {
        const { count } = releaseContents(release, plan);
        const status = shipped ? { tone: 'released' as const } : releaseStatusOf(release);
        const cue = shipped ? null : releaseCue(release);
        return (
          <RailItem key={release.releaseId} selected={selectedId === release.releaseId} onClick={() => onSelect(release.releaseId)}>
            <span data-release={release.releaseId} className="flex min-w-0 flex-1 items-start gap-2.5 tabular-nums">
              <StatusIcon tone={status.tone} size={16} className="mt-0.5 shrink-0" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  {release.version !== null && <span className="shrink-0 text-xs text-muted-foreground">{release.version}</span>}
                  <span className="label min-w-0 flex-1 truncate">{plainTitle(milestoneName(release))}</span>
                </span>
                <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  {count !== undefined && <span>{slicesWord(count)}</span>}
                  {shipped && release.commitId !== null && <code title={release.commitId} className="font-mono">{release.commitId.slice(0, 7)}</code>}
                  {cue !== null && <span className={cn(cue.failed && 'text-destructive')}>{cue.text}</span>}
                  <span>{ago(release.releasedAt ?? release.updatedAt)}</span>
                </span>
              </span>
            </span>
          </RailItem>
        );
      })}
    </>
  );
}

function ReleaseFlatGroup({ name, tone, items, plan, onSelect, shipped = false }: {
  readonly name: string;
  readonly tone: StatusTone;
  readonly items: readonly Release[];
  readonly plan: PlanSlices | null;
  readonly onSelect: (releaseId: string) => void;
  readonly shipped?: boolean;
}) {
  if (!items.length) return null;
  return (
    <FlatGroup label={name} tone={tone} count={items.length}>
      <FlatList aria-label={name}>
        {items.map((release) => {
          const { count } = releaseContents(release, plan);
          const status = shipped ? { tone: 'released' as const } : releaseStatusOf(release);
          const cue = shipped ? null : releaseCue(release);
          const meta = (
            <span className="inline-flex items-center gap-2">
              {count !== undefined && <span>{slicesWord(count)}</span>}
              {cue !== null && <span className={cn(cue.failed && 'text-destructive')}>{cue.text}</span>}
            </span>
          );
          return (
            <FlatListRow key={release.releaseId} data-release={release.releaseId}>
              <StatusRow
                tone={status.tone}
                code={release.version ?? undefined}
                title={plainTitle(milestoneName(release))}
                meta={meta}
                cue={ago(release.releasedAt ?? release.updatedAt)}
                onClick={() => onSelect(release.releaseId)}
              />
            </FlatListRow>
          );
        })}
      </FlatList>
    </FlatGroup>
  );
}

type GateDecision = 'go' | 'notYet' | 'dismiss' | 'abort';
type GateAction = GateDecision | 'retry' | 'notes' | 'version' | 'set_images' | 'reprobe';

const isImageAction = (action: GateAction | null) => action === 'set_images' || action === 'reprobe';

interface Gate extends ReleaseActionState {
  readonly action: GateAction | null;
  readonly draft: string | null;
  readonly notesDraft: string | null;
}

/** State transitions retire the old gate (and any reply still in flight) while keeping drafts across tab/release switches. */
function useReleaseGates(releases: readonly Release[] | undefined) {
  const [previous, setPrevious] = useState(new Map<string, Store<Gate>>());
  const gates = new Map<string, Store<Gate>>();
  for (const release of releases ?? []) {
    const key = gateKey(release);
    gates.set(key, previous.get(key) ?? new Store<Gate>({ action: null, busy: false, error: null, draft: null, notesDraft: null }));
  }
  if (gates.size !== previous.size || [...gates.keys()].some((key) => !previous.has(key))) setPrevious(gates);
  return gates;
}

const gateKey = (release: Release) => `${release.releaseId}:${release.state}:${release.notYet}`;

function useReleaseCalls(projectId: string, release: Release, gate: Store<Gate>) {
  const socket = useTransport();
  const state = useStore(gate, (value) => value);
  const run = (action: GateAction, call: () => Promise<unknown>) => {
    if (gate.get().busy) return;
    void runReleaseAction(call, (result) => {
      const keepDraft = isImageAction(action) || action === 'notes' || action === 'version' || (action === 'notYet' && (result.busy || result.error !== null));
      gate.update((current) => ({ ...result, action, draft: keepDraft ? current.draft : null, notesDraft: current.notesDraft }));
    });
  };
  const setDraft = (draft: string | null) => gate.update((current) => ({ ...current, draft }));
  const setNotesDraft = (notesDraft: string | null) => gate.update((current) => ({ ...current, notesDraft }));
  const decide = (decision: GateDecision, note = '') =>
    run(decision, () => socket.call('release.decide', { ...(release.milestoneId === null ? { releaseId: release.releaseId } : { milestoneId: release.milestoneId }), decision, ...(note === '' ? {} : { note }) }, projectId));
  // Retrying a milestone's release also retries its held slices; a train (no milestone) retries the release alone.
  const retry = () => run('retry', () => (release.milestoneId === null
    ? socket.call('release.decide', { releaseId: release.releaseId, decision: 'retry' }, projectId)
    : socket.call('pipeline.retry', { target: 'milestone', milestoneId: release.milestoneId }, projectId)));
  const saveNotes = (notes: string) => run('notes', () => socket.call('release.editNotes', { releaseId: release.releaseId, notes }, projectId));
  const setVersion = (version: string) => run('version', () => socket.call('release.setVersion', { releaseId: release.releaseId, version }, projectId));
  return { ...state, pending: state.busy ? state.action : null, image: isImageAction(state.action), setDraft, setNotesDraft, decide, retry, saveNotes, setVersion, run };
}

type Calls = ReturnType<typeof useReleaseCalls>;

const Failure = ({ message }: { readonly message: string }) => <p role="alert" className="small text-destructive">{message}</p>;

const hasDecisions = (release: Release) => release.state === 'awaiting_gate' || release.state === 'held';

function MoreActions({ calls, size, drawer, version }: {
  readonly calls: Calls;
  readonly size: 'sm' | 'md';
  readonly drawer: boolean;
  readonly version: string | null;
}) {
  const props = { size, className: cn('flex-none!', drawer && 'md:ml-0 max-md:mr-auto') };
  const label = 'More release actions';
  if (calls.busy) {
    return <Button {...props} className={cn(props.className, 'aspect-square px-0')} disabled aria-label={label} icon="ellipsis" loading={calls.pending === 'dismiss'} />;
  }
  return <ActionMenu {...props} label={label}
    items={[{ id: 'dismiss', label: version === null ? 'Dismiss' : `Dismiss ${version}`, onSelect: () => calls.decide('dismiss') }]} />;
}

function decisions(release: Release, size: 'sm' | 'md', stretch: boolean, calls: Calls, drawer: boolean) {
  if (!hasDecisions(release)) return null;
  const { busy, decide, retry } = calls;
  return (
    <ButtonGroup stretch={stretch} className={cn(drawer && 'w-full flex-row-reverse md:w-auto')}>
      {release.state === 'held'
        ? <Button variant="primary" icon="refresh-cw" size={size} disabled={busy} loading={calls.pending === 'retry'} onClick={retry}>Retry</Button>
        : <Button className="min-w-0 max-md:px-2" variant="primary" icon="rocket" size={size} disabled={busy} loading={calls.pending === 'go'} onClick={() => decide('go')}>
            <span className="truncate">{`Release ${release.version ?? 'it'}`}</span>
          </Button>}
      {awaitsOwner(release) && <Button className="max-md:px-3" size={size} disabled={busy || calls.draft !== null} onClick={() => calls.setDraft('')}>Not yet</Button>}
      {!pastPublishPoint(release) && <MoreActions calls={calls} size={size} drawer={drawer} version={release.version} />}
    </ButtonGroup>
  );
}

function Feedback({ calls }: { readonly calls: Calls }) {
  return (
    <>
      {calls.draft !== null && (
        <NoteForm confirm="Hold it back" prompt="Why not yet (optional)" optional busy={calls.busy} loading={calls.pending === 'notYet'}
          draft={{ value: calls.draft, onChange: calls.setDraft }} onCancel={() => calls.setDraft(null)}
          onSend={(note) => calls.decide('notYet', note)} />
      )}
      {calls.error !== null && !calls.image && calls.action !== 'version' && <Failure message={calls.error} />}
    </>
  );
}
