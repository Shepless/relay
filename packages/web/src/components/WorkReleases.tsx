import { sliceStatusOf, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Store, useStore } from '../transport/store';
import { messageOf } from '../transport/error';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button, ButtonGroup } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { ItemCard } from './relay/ItemCard';
import { plainTitle } from './display-subject';
import { Column } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { EmptyState, StatusRow } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { ago } from './work-index';
import { shownMilestoneCode } from './MilestoneParts';
import { TrainCard, slicesWord, type Train } from './release-train';
import { NoteForm, milestoneName, pastPublishPoint, publishPhaseText, releaseStatusOf, runReleaseAction, type ReleaseActionState, type Release } from './release-parts';
import { useImageDecisions } from './ReleasePublishPlan';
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

function usePlanSlices(projectId: string) {
  const entry = useView({ name: 'plan', projectId });
  const plan = useLastReady(entry);
  const index = useMemo(() => {
    if (plan === null) return null;
    const byRelease = new Map<string, PlanSlice[]>();
    const availableByMilestone = new Map<string, PlanSlice[]>();
    for (const milestone of plan.milestones) {
      const milestoneCode = shownMilestoneCode(milestone);
      const available: PlanSlice[] = [];
      milestone.slices.forEach((slice, at) => {
        const rank = String(at + 1).padStart(2, '0');
        const enriched: PlanSlice = { ...slice, code: milestoneCode === null ? rank : `${milestoneCode} · ${rank}` };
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
    return { byRelease, availableByMilestone };
  }, [plan]);
  return { index, error: entry.status === 'error' ? entry.message : null };
}

function releaseContents(release: Release, plan: PlanSlices | null) {
  if (plan === null) return { slices: null, count: release.sliceCount };
  const pinned = plan.byRelease.get(release.releaseId) ?? [];
  const count = release.sliceCount ?? pinned.length;
  // The releases view counts pins. Publishing an unpinned legacy milestone takes its available slices instead.
  if (release.state !== 'released' && release.milestoneId !== null && count === 0) {
    const slices = plan.availableByMilestone.get(release.milestoneId) ?? [];
    return { slices, count: slices.length };
  }
  return { slices: pinned, count };
}

interface ReleasesProps {
  readonly projectId: string;
  readonly header?: (branch: string | null) => ReactNode;
  readonly footer?: HTMLElement | null;
}

/** Keyed on the project, so nothing read for one project (its releases, its pull requests) shows under another. */
export function WorkReleases(props: ReleasesProps) {
  return <ProjectReleases key={props.projectId} {...props} />;
}

/** A release the owner has not yet decided on: at the gate and not held back. */
const awaitsOwner = (release: Release): boolean => release.state === 'awaiting_gate' && !release.notYet;

/** The next train, only once it carries a slice. */
const trainOf = (train: Train | undefined): Train | null => (train !== undefined && train.slices.length > 0 ? train : null);

function CardSkeleton({ title, meta, actions = false }: { title: string; meta: string; actions?: boolean }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
      <div className="flex items-center gap-2">
        <Skeleton className="size-4 rounded-full" />
        <Skeleton className={cn('h-3.5', title)} />
        {actions && <Skeleton className="ml-auto h-3 w-7" />}
      </div>
      <Skeleton className={cn('ml-6 h-3', meta)} />
      {actions && (
        <div className="flex gap-2 md:ml-6">
          <Skeleton className="h-8 w-30 rounded-full md:h-7" />
          <Skeleton className="h-8 w-18 rounded-full md:h-7" />
        </div>
      )}
    </div>
  );
}

function ReleasesPending() {
  return (
    <div role="status" aria-label="Loading releases" aria-busy="true" className="flex flex-col gap-2">
      <Skeleton className="mx-1 my-2 h-3.5 w-28" />
      <CardSkeleton title="w-[62%]" meta="w-[46%]" actions />
      <Skeleton className="mx-1 mt-5 mb-2 h-3.5 w-20" />
      <CardSkeleton title="w-[54%]" meta="w-[38%]" />
      <CardSkeleton title="w-[48%]" meta="w-[30%]" />
    </div>
  );
}

/** The groups of the Releases screen, to go inside its `Page`. */
function ProjectReleases({ projectId, header, footer }: ReleasesProps) {
  const entry = useView({ name: 'releases', projectId });
  const value = useLastReady(entry);
  return (
    <>
      {header?.(value?.train?.targetBranch ?? null)}
      <ReleaseList projectId={projectId} value={value} footer={footer ?? null}
        error={entry.status === 'error' ? entry.message : null} />
    </>
  );
}

function ReleaseList({ projectId, value, footer, error }: {
  readonly projectId: string;
  readonly value: RpcOutput<'release.list'> | null;
  readonly footer: HTMLElement | null;
  readonly error: string | null;
}) {
  const pulls = useOpenPullRequests(projectId);
  const plan = usePlanSlices(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const gates = useReleaseGates(value?.releases);
  const cards = useRef(new Map<string, HTMLDivElement>());
  const [openId, setOpenId] = useState<string | null>(null);
  if (error !== null) return <EmptyState tone="error" icon="circle-alert" title="Releases could not be read" description={error} />;
  if (value === null) return <ReleasesPending />;
  const prepared = value.releases.filter((release) => release.state !== 'released');
  const shipped = value.releases.filter((release) => release.state === 'released');
  const train = trainOf(value.train);
  if (prepared.length === 0 && shipped.length === 0 && train === null) {
    return <EmptyState size="page" icon="rocket" title="Nothing unreleased" description="Completed slices collect here once they land. Cut a release whenever the train is worth shipping; milestones don't have to finish first." />;
  }
  const disclosure = (release: Release): ReleaseCardProps => ({
    release, phone, cards,
    ...releaseContents(release, plan.index),
    projectId, gate: gates.get(gateKey(release))!,
    open: openId === release.releaseId,
    onToggle: () => setOpenId((current) => (current === release.releaseId ? null : release.releaseId)),
  });
  const active = prepared.map(disclosure);
  const history = shipped.map(disclosure);
  // Keep drafts for editable releases on close. Shipped history only needs the open inspector.
  const inspectors = [...active, ...history.filter((item) => item.open)];
  return (
    <>
      <ReleaseGroups projectId={projectId} train={train} latest={shipped[0]?.version ?? null}
        phone={phone} footer={footer} prepared={active} shipped={history} />
      {inspectors.map((item) => (
        <ReleaseInspector key={item.release.releaseId} {...item}
          planError={plan.error} pulls={item === active[0] ? pulls : NO_PULLS} />
      ))}
    </>
  );
}

interface ReleaseGroupsProps {
  readonly footer: HTMLElement | null;
  readonly projectId: string;
  readonly train: Train | null;
  /** The newest shipped version, the base the train's version picker bumps from. */
  readonly latest: string | null;
  readonly phone: boolean;
  readonly prepared: readonly ReleaseCardProps[];
  readonly shipped: readonly ReleaseCardProps[];
}

/** Gates first, then releases in flight, the next train (on top while nothing is prepared), then shipped history. */
function ReleaseGroups({ projectId, train, latest, phone, footer, prepared, shipped }: ReleaseGroupsProps) {
  const gates = prepared.filter((props) => awaitsOwner(props.release));
  const inFlight = prepared.filter((props) => !awaitsOwner(props.release));
  const blocked = prepared.length > 0;
  const trainCard = train === null ? null : (
    <Group name="Next train" count={train.slices.length}>
      <TrainCard projectId={projectId} train={train} latest={latest} blocked={blocked} phone={phone} footer={footer} />
    </Group>
  );
  return (
    <Column gap={3} className="tabular-nums [overflow-wrap:anywhere]">
      {!blocked && trainCard}
      <ReleaseGroup name="Awaiting you" tone="needs_user" items={gates} />
      <ReleaseGroup name="In flight" tone="building" items={inFlight} />
      {blocked && trainCard}
      <ShippedGroup items={shipped} />
    </Column>
  );
}

interface ReleaseCardProps {
  readonly cards: RefObject<Map<string, HTMLDivElement>>;
  readonly projectId: string;
  readonly gate: Store<Gate>;
  readonly release: Release;
  readonly count: number | undefined;
  readonly slices: readonly PlanSlice[] | null;
  readonly open: boolean;
  /** Touch layout: stacked rows, 44px buttons. */
  readonly phone: boolean;
  readonly onToggle: () => void;
}

function ReleaseGroup({ name, tone, items }: { readonly name: string; readonly tone: StatusTone; readonly items: readonly ReleaseCardProps[] }) {
  if (!items.length) return null;
  return (
    <Group name={name} tone={tone} count={items.length}>
      {items.map((props) => <ReleaseCard key={props.release.releaseId} {...props} />)}
    </Group>
  );
}

function ShippedGroup({ items }: { readonly items: readonly ReleaseCardProps[] }) {
  if (!items.length) return null;
  return (
    <Group name="Shipped" tone="released" count={items.length}>
      <div role="list" className="flex min-w-0 flex-col border-y border-hairline max-md:-mx-4">
        {items.map((props) => <ShippedReleaseRow key={props.release.releaseId} {...props} />)}
      </div>
    </Group>
  );
}

const registerCard = (cards: RefObject<Map<string, HTMLDivElement>>, releaseId: string) => (node: HTMLDivElement | null) => {
  if (node) cards.current.set(releaseId, node);
  else cards.current.delete(releaseId);
};

function shippedMeta(count: number | undefined, commitId: string | null, phone: boolean): ReactNode {
  const slices = count === undefined ? null : slicesWord(count);
  if (phone || commitId === null) return slices;
  return (
    <span className="inline-flex items-center gap-3.5">
      {slices !== null && <span>{slices}</span>}
      <code title={commitId}>{commitId.slice(0, 7)}</code>
    </span>
  );
}

function ShippedReleaseRow({ release, count, phone, open, onToggle, cards }: ReleaseCardProps) {
  return (
    <div
      ref={registerCard(cards, release.releaseId)}
      role="listitem"
      data-release={release.releaseId}
      aria-current={open || undefined}
      className={cn(
        'relative rounded-sm wrap-anywhere before:pointer-events-none before:absolute before:right-3 before:top-0 before:left-10 before:h-px before:bg-hairline first:before:hidden md:before:left-16',
        open ? 'bg-sidebar-accent' : 'hover:bg-secondary focus-within:bg-secondary',
      )}
    >
      <StatusRow
        layout="dense"
        tone="released"
        code={release.version ?? undefined}
        title={plainTitle(milestoneName(release))}
        meta={shippedMeta(count, release.commitId, phone)}
        cue={ago(release.releasedAt ?? release.updatedAt)}
        onClick={onToggle}
      />
    </div>
  );
}

function Group({ name, tone, count, children }: {
  readonly name: string;
  readonly tone?: StatusTone;
  readonly count: number;
  readonly children: ReactNode;
}) {
  return (
    <section aria-label={name} className="flex min-w-0 flex-col gap-2">
      <h2 className="flex h-8 items-center gap-2 px-1 text-[13px] font-semibold">
        {tone ? <StatusIcon tone={tone} size={14} animate={false} /> : <Icon name="clock" size={14} className="text-muted-foreground" />}
        {name}
        <span className="text-xs font-medium tabular-nums text-muted-foreground">{count}</span>
      </h2>
      {children}
    </section>
  );
}

type GateDecision = 'go' | 'notYet' | 'dismiss' | 'abort';
type GateAction = GateDecision | 'retry' | 'notes' | 'set_images' | 'reprobe';

const isImageAction = (action: GateAction | null) => action === 'set_images' || action === 'reprobe';

interface Gate extends ReleaseActionState {
  readonly action: GateAction | null;
  readonly draft: string | null;
}

/** Card and footer subscribe to the same gate. Editing a reason only updates that release.
 * A state transition retires the old gate, including any reply still in flight. */
function useReleaseGates(releases: readonly Release[] | undefined) {
  const [previous, setPrevious] = useState(new Map<string, Store<Gate>>());
  const gates = new Map<string, Store<Gate>>();
  for (const release of releases ?? []) {
    const key = gateKey(release);
    gates.set(key, previous.get(key) ?? new Store<Gate>({ action: null, busy: false, error: null, draft: null }));
  }
  if (gates.size !== previous.size || [...gates.keys()].some((key) => !previous.has(key))) setPrevious(gates);
  return gates;
}

const gateKey = (release: Release) => `${release.releaseId}:${release.state}:${release.notYet}`;

function useReleaseCalls({ projectId, release, gate }: ReleaseCardProps) {
  const socket = useTransport();
  const state = useStore(gate, (value) => value);
  const run = (action: GateAction, call: () => Promise<unknown>) => {
    if (gate.get().busy) return;
    void runReleaseAction(call, (result) => {
      const keepDraft = isImageAction(action) || action === 'notes' || (action === 'notYet' && (result.busy || result.error !== null));
      gate.update((current) => ({ ...result, action, draft: keepDraft ? current.draft : null }));
    });
  };
  const setDraft = (draft: string | null) => gate.update((current) => ({ ...current, draft }));
  const decide = (decision: GateDecision, note = '') =>
    run(decision, () => socket.call('release.decide', { ...(release.milestoneId === null ? { releaseId: release.releaseId } : { milestoneId: release.milestoneId }), decision, ...(note === '' ? {} : { note }) }, projectId));
  // Retrying a milestone's release also retries its held slices; a train (no milestone) retries the release alone.
  const retry = () => run('retry', () => (release.milestoneId === null
    ? socket.call('release.decide', { releaseId: release.releaseId, decision: 'retry' }, projectId)
    : socket.call('pipeline.retry', { target: 'milestone', milestoneId: release.milestoneId }, projectId)));
  const saveNotes = (notes: string) => run('notes', () => socket.call('release.editNotes', { releaseId: release.releaseId, notes }, projectId));
  return { ...state, pending: state.busy ? state.action : null, image: isImageAction(state.action), setDraft, decide, retry, saveNotes, run };
}

type Calls = ReturnType<typeof useReleaseCalls>;

const Failure = ({ message }: { readonly message: string }) => <p role="alert" className="small text-destructive">{message}</p>;

const hasDecisions = (release: Release) => release.state === 'awaiting_gate' || release.state === 'held';

function MoreActions({ calls, size, drawer, version }: {
  calls: Calls; size: 'sm' | 'md'; drawer: boolean; version: string | null;
}) {
  const props = { size, className: cn('flex-none!', drawer && 'mr-auto') };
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
    <ButtonGroup stretch={stretch} className={cn(drawer && 'w-full flex-row-reverse')}>
      {release.state === 'held'
        ? <Button variant={drawer ? 'primary' : 'outline'} icon="refresh-cw" size={size} disabled={busy} loading={calls.pending === 'retry'} onClick={retry}>Retry</Button>
        : <Button className="min-w-0 max-md:px-2" variant="primary" icon="rocket" size={size} disabled={busy} loading={calls.pending === 'go'} onClick={() => decide('go')}>
            <span className="truncate">{`Release ${release.version ?? 'it'}`}</span>
          </Button>}
      {awaitsOwner(release) && <Button className={cn('max-md:px-3', !drawer && 'max-md:flex-none!')} size={size} disabled={busy || calls.draft !== null} onClick={() => calls.setDraft('')}>Not yet</Button>}
      {!pastPublishPoint(release) && <MoreActions calls={calls} size={size} drawer={drawer} version={release.version} />}
    </ButtonGroup>
  );
}

function Feedback({ calls, drawer = false }: { readonly calls: Calls; readonly drawer?: boolean }) {
  return (
    <>
      {calls.draft !== null && (
        <NoteForm confirm="Hold it back" prompt="Why not yet (optional)" optional busy={calls.busy} loading={calls.pending === 'notYet'}
          draft={{ value: calls.draft, onChange: calls.setDraft }} onCancel={() => calls.setDraft(null)}
          onSend={(note) => calls.decide('notYet', note)} />
      )}
      {calls.error !== null && !(drawer && calls.image) && <Failure message={calls.error} />}
    </>
  );
}

function ReleaseInspector(props: ReleaseCardProps & { pulls: Pulls; planError: string | null }) {
  const { release, phone, cards } = props;
  const calls = useReleaseCalls(props);
  const notes = useReleaseNotes(calls.saveNotes, calls.pending === 'notes');
  const images = useImageDecisions(props.projectId, release, {
    busy: calls.busy, error: calls.image ? calls.error : null, reprobing: calls.pending === 'reprobe', run: calls.run,
  });
  if (!props.open) return null;
  const focusCard = () => cards.current.get(release.releaseId)?.querySelector<HTMLElement>('[role="button"]')?.focus();
  return (
    <ReleaseSlideOver {...props} notes={notes} images={images} busy={calls.busy} aborting={calls.pending === 'abort'}
      onAbort={() => calls.decide('abort')} onClose={props.onToggle} focusCard={focusCard}
      footer={<>
        {calls.draft === null && decisions(release, 'md', phone, calls, true)}
        <Feedback calls={calls} drawer />
      </>} />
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

function ReleaseCard(props: ReleaseCardProps) {
  const { release, count, phone, open, onToggle, cards } = props;
  const calls = useReleaseCalls(props);
  const status = releaseStatusOf(release);
  const cue = releaseCue(release);
  const title = [release.version, plainTitle(milestoneName(release))].filter(Boolean).join(' · ');
  return (
    <Column>
      <div
        ref={registerCard(cards, release.releaseId)}
        data-release={release.releaseId}
        className={cn('min-w-0 rounded-lg border bg-card hover:bg-secondary', awaitsOwner(release) ? 'border-warning/20' : 'border-border', open && 'bg-selection')}
      >
        <ItemCard kind="release" expanded={open} indicator={<StatusIcon tone={status.tone} />} title={title}
          cue={ago(release.releasedAt ?? release.updatedAt)} onClick={onToggle}
          actions={decisions(release, 'sm', phone, calls, false)}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground max-md:text-[13px]">
            {count !== undefined && <span>{slicesWord(count)}</span>}
            {release.commitId !== null && <code title={release.commitId}>{release.commitId.slice(0, 7)}</code>}
            {cue !== null && <span className={cn(cue.failed && 'text-destructive')}>{cue.text}</span>}
          </div>
        </ItemCard>
      </div>
      {!open && <Feedback calls={calls} />}
    </Column>
  );
}
