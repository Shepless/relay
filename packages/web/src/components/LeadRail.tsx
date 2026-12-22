import type { RpcOutput, RunId, SessionId, SliceId } from '@relay-v3/contract';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useRightRailSlot } from '../layouts/header-slot';
import { navigate, projectHref } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { useMediaQuery, XL_UP } from '../ui/use-media-query';
import { ActiveWork, WorkGroup, PlaybookRow, QueuedWork, SliceCard, useRailWork, type RailPlaybook, type RailSlice, type RailWork } from './LeadRailWork';
import type { RunningAgent } from './lead-chat-state';
import { EmptyState, StatusRow } from './relay/Panel';
import { StatusBadge, StatusDot } from './relay/Status';
import { Rail, Sheet } from './relay/Templates';
import { SegmentedControl } from './relay/SegmentedControl';
import { Button, IconButton } from './relay/Button';
import { Icon } from './relay/Icon';
import { Skeleton } from './relay/Extras';
import type { Diff } from './diff/diff-state';
import { LeadSource, type SourcePick } from './LeadSource';
import { useLoadFullFile } from './diff/SourceDiffSheet';
import { plainTitle } from './display-subject';
import { useCardAction } from './InlineCard';
import { duration } from './SliceStepTrack';
import { ExitPresence } from '../ui/presence';

const LeadTerminal = lazy(() => import('./LeadTerminal'));

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];
type Release = RpcOutput<'release.list'>['releases'][number];

export interface ChatJumpTarget {
  readonly itemId: number;
  readonly ordinal: number;
}

interface LeadRailProps {
  readonly projectId: string;
  readonly needs: readonly Need[] | null;
  /** The active Lead chats: a need raised in one of them opens it. */
  readonly leadChats: readonly ChatSummary[];
  readonly runningAgents: readonly RunningAgent[];
  readonly onOpenChat: (sessionId: SessionId, target?: ChatJumpTarget) => void;
  /** Opens an agent's transcript, read-only, in the screen's agent slide-over. */
  readonly onOpenAgent: (agent: RunningAgent) => void;
  /** Opens a slice in the screen's live slice slide-over. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
  /** Opens a playbook run in the screen's live playbook slide-over. */
  readonly onOpenPlaybook: (runId: RunId) => void;
}

/**
 * Agents, Source and Terminal, docked beside the chat from `xl` up.
 * Narrower screens mount nothing, so no live `workRail`/`releases` subscription or timer runs for a rail nobody sees;
 * they open the same items in `LeadActivity`.
 */
export function LeadRail(props: LeadRailProps) {
  if (!useMediaQuery(XL_UP)) return null;
  return <DockedRail {...props} />;
}

function DockedRail(props: LeadRailProps) {
  const view = useRailView(props);
  const slot = useRightRailSlot();
  const rail = <ResizableRail {...view} />;
  // In the shell the rail takes the full-height column beside the top bar; standalone it stays inline.
  return slot === null ? rail : createPortal(rail, slot);
}

const WIDTH_KEY = 'relay.leadRail.width';
const MIN_WIDTH = 340;
const MAX_WIDTH = 720;
const clampWidth = (width: number) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)));

function initialWidth() {
  try {
    const stored = localStorage.getItem(WIDTH_KEY);
    if (stored && /^\d+$/.test(stored) && Number.isSafeInteger(Number(stored))) return clampWidth(Number(stored));
  } catch {
    // Storage may be blocked by browser policy. Keep resizing available in memory.
  }
  return null;
}

// Numeric equivalent of clamp(340px, 28vw, 416px) for Rail, drag origins and aria-valuenow.
const defaultWidth = () => Math.min(416, Math.max(340, Math.round(window.innerWidth * 0.28)));
function watchWidth(update: () => void) {
  window.addEventListener('resize', update);
  return () => window.removeEventListener('resize', update);
}

function ResizableRail({ header, panel }: ReturnType<typeof useRailView>) {
  const [saved, setWidth] = useState(initialWidth);
  const [collapsed, setCollapsed] = useState(false);
  const responsive = useSyncExternalStore(watchWidth, defaultWidth);
  const width = saved ?? responsive;
  const drag = useRef<{ id: number; right: number; latest: number } | null>(null);
  const commit = (next: number | null) => {
    const value = next === null ? null : clampWidth(next);
    setWidth(value);
    try {
      if (value === null) localStorage.removeItem(WIDTH_KEY);
      else localStorage.setItem(WIDTH_KEY, String(value));
    } catch {
      // A denied write should not undo the user's resize.
    }
  };
  const finish = (event: PointerEvent) => {
    const capture = drag.current;
    if (!capture || capture.id !== event.pointerId) return;
    drag.current = null;
    // React can batch the last move with pointerup before the new width renders.
    commit(capture.latest);
  };
  const handle = (
    <div role="separator" tabIndex={0} aria-label="Lead panel width" aria-orientation="vertical"
      aria-valuemin={MIN_WIDTH} aria-valuemax={MAX_WIDTH} aria-valuenow={width} aria-valuetext={`${width} pixels`}
      className="group absolute inset-y-0 -left-[5px] z-10 flex w-[9px] cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none"
      onDoubleClick={() => commit(null)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        commit(width + (event.key === 'ArrowLeft' ? 8 : -8));
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, right: width + event.clientX, latest: width };
      }}
      onPointerMove={(event) => {
        const capture = drag.current;
        if (!capture || capture.id !== event.pointerId) return;
        capture.latest = clampWidth(capture.right - event.clientX);
        setWidth(capture.latest);
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    >
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-px group-hover:bg-foreground/20 group-active:bg-foreground/20" />
      <span aria-hidden="true" className="pointer-events-none relative flex h-7 w-[7px] items-center justify-center rounded-full border border-edge bg-card group-focus-visible:ring-2 group-focus-visible:ring-primary">
        <span className="h-3 w-[1.5px] rounded-full bg-muted-foreground group-hover:bg-foreground group-active:bg-foreground group-focus-visible:bg-foreground" />
      </span>
    </div>
  );
  if (collapsed) return (
    <div className="p-2">
      <IconButton variant="toolbar" icon="panel-right" label="Show inspector" onClick={() => setCollapsed(false)} />
    </div>
  );
  const toolbar = (
    <div className="flex w-full min-w-0 items-center gap-2 px-2.5">
      <div className="flex min-w-0 flex-1 items-center [&_button]:gap-1 [&_button]:px-0.5">{header}</div>
      <IconButton variant="toolbar" size="sm" icon="panel-right" label="Collapse inspector" onClick={() => setCollapsed(true)} />
    </div>
  );
  return (
    <div className="flex min-h-0 shrink-0 bg-background">
      <Rail width="lead" side="right" resize={{ width, handle }} topBarAligned aria-label="Lead panel" header={toolbar}>
        {panel}
      </Rail>
    </div>
  );
}

interface LeadActivityProps extends LeadRailProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** Below `xl`: the rail's items in an inspector Sheet, opened by the Activity button. Closed, it subscribes to nothing. */
export function LeadActivity({ open, ...props }: LeadActivityProps) {
  return <ExitPresence value={open || null}>{() => <OpenActivity {...props} />}</ExitPresence>;
}

function OpenActivity({ onOpenChange, onOpenChat, onOpenAgent, onOpenSlice, onOpenPlaybook, ...rail }: Omit<LeadActivityProps, 'open'>) {

  const closeThen =
    <A extends unknown[]>(act: (...args: A) => void) =>
    (...args: A) => {
      onOpenChange(false);
      act(...args);
    };
  const view = useRailView({ ...rail, onOpenChat: closeThen(onOpenChat), onOpenAgent: closeThen(onOpenAgent), onOpenSlice: closeThen(onOpenSlice), onOpenPlaybook: closeThen(onOpenPlaybook) });
  return (
    <Sheet
      open
      onOpenChange={onOpenChange}
      onEscapeKeyDown={event => {
        // Radix listens on document capture, before xterm can handle the key.
        if (event.target instanceof HTMLTextAreaElement && event.target.matches('[data-relay-terminal-input]:enabled')) {
          event.preventDefault();
        }
      }}
      kind="inspector"
      title="Activity"
      below={<div className="px-4 pb-2">{view.header}</div>}
      className="bg-background md:w-rail-lead max-md:h-[88%]"
    >
      <div className="flex h-full min-h-full flex-1 flex-col gap-0.5 p-2">{view.panel}</div>
    </Sheet>
  );
}

const NO_RELEASES: readonly Release[] = [];
const NO_NEEDS: readonly Need[] = [];
const NO_SLICES: readonly RailSlice[] = [];
const NO_PLAYBOOKS: readonly RailPlaybook[] = [];

/** The rail's facts: what needs the owner, what runs and what is queued. */
function useRailFacts(projectId: string, needList: readonly Need[] | null, agents: readonly RunningAgent[]) {
  const work = useRailWork(projectId);
  const releases = useLastReady(useView({ name: 'releases', projectId }))?.releases ?? NO_RELEASES;
  const gates = useMemo(() => releases.filter((release) => release.state === 'awaiting_gate'), [releases]);
  const ownerSlices = work?.owner ?? NO_SLICES;
  // The inbox also carries held slices. Prefer the full card once its workflow and hold details arrive.
  const needs = useMemo(() => {
    const shown = new Set(ownerSlices.map(({ slice }) => slice.sliceId));
    return (needList ?? NO_NEEDS).filter(need => need.sliceId === null || !shown.has(need.sliceId));
  }, [needList, ownerSlices]);
  const running = work?.running ?? NO_SLICES;
  const queued = work?.queued ?? NO_SLICES;
  const { ownerPlaybooks, runningPlaybooks, otherAgents } = usePlaybookFacts(work, agents);
  const runningCount = running.length + runningPlaybooks.length;
  const needCount = gates.length + needs.length + ownerSlices.length + ownerPlaybooks.length;
  return {
    loadingWork: work === null, loadingOwner: releases === NO_RELEASES || needList === null,
    gates, needs, ownerSlices, ownerPlaybooks, running, runningPlaybooks, otherAgents, queued, needCount,
    activeCount: runningCount + otherAgents.filter(agent => agent.state === 'running').length,
    liveCount: needCount + runningCount + otherAgents.length + queued.length,
    loading: needList === null || work === null,
  };
}

/** The rail's playbook runs by group, and the running agents that are not a playbook step (those show as their run). */
function usePlaybookFacts(work: RailWork | null, agents: readonly RunningAgent[]) {
  // The chats view keeps each worker until its run closes, even after its own dispatch ends.
  const otherAgents = useMemo(() => work === null ? agents : agents.filter(agent => !work.playbookSessions.has(agent.sessionId)), [agents, work]);
  return {
    ownerPlaybooks: work?.playbooks.owner ?? NO_PLAYBOOKS,
    runningPlaybooks: work?.playbooks.running ?? NO_PLAYBOOKS,
    otherAgents,
  };
}

type RailFacts = ReturnType<typeof useRailFacts>;

function AgentsLabel({ needCount, activeCount }: Pick<RailFacts, 'needCount' | 'activeCount'>) {
  const waiting = needCount > 0;
  return (
    <>
      <Icon name="users" />Agents
      {(waiting || activeCount > 0) && (
        <>
          <StatusDot tone={waiting ? 'needs_user' : 'building'}
            className={waiting ? 'rounded-full' : 'animate-pulse motion-reduce:animate-none'} />
          <span className="sr-only">{waiting ? `${needCount} ${needCount === 1 ? 'needs' : 'need'} you` : `${activeCount} active`}</span>
        </>
      )}
    </>
  );
}

/** The tabs and the open tab's panel, shared by the docked rail and the Activity sheet. */
function useRailView(props: LeadRailProps) {
  const facts = useRailFacts(props.projectId, props.needs, props.runningAgents);
  const [last, remember] = useState<{ projectId: string; diff: Diff }>();
  const [tab, setTab] = useState('agents');
  return {
    header: <SegmentedControl block aria-label="Inspector" size="slim" value={tab} onValueChange={setTab} items={[
      { value: 'agents', label: <AgentsLabel needCount={facts.needCount} activeCount={facts.activeCount} /> },
      { value: 'source', label: <><Icon name="git-branch" />Source</> },
      { value: 'terminal', label: <><Icon name="terminal" />Terminal</> },
    ]} />,
    panel: tab === 'terminal' ? (
      <Suspense fallback={<Skeleton className="flex-1" />}>
        <LeadTerminal key={props.projectId} projectId={props.projectId} />
      </Suspense>
    ) : tab === 'agents' ? <Agents {...props} facts={facts} /> : <LiveSource key={props.projectId} projectId={props.projectId}
      cached={last?.projectId === props.projectId ? last.diff : undefined} remember={remember} />,
  };
}

interface SourceCache {
  cached: Diff | undefined;
  remember: (snapshot: { projectId: string; diff: Diff }) => void;
}

const WORKING: SourcePick = { target: 'working' };
interface Lists { worktrees?: Diff['worktrees'] | undefined; milestoneWorktrees?: Diff['milestoneWorktrees'] | undefined }

/** Whether the latest lists still hold the picked checkout: only a list that omits it confirms it is gone, never an unknown one. */
function isGone(pick: SourcePick, { worktrees, milestoneWorktrees }: Lists): boolean {
  if (pick.target === 'slice') return !!worktrees && !worktrees.some(build => build.sliceId === pick.sliceId);
  return pick.target === 'milestone' && !!milestoneWorktrees && !milestoneWorktrees.some(copy => copy.milestoneId === pick.milestoneId);
}

function LiveSource({ projectId, ...cache }: SourceCache & { projectId: string }) {
  const work = useLastReady(useView({ name: 'workRail', projectId }));
  const [selected, select] = useState<SourcePick>(WORKING);
  // The engine's on-disk checkouts, from the last Source snapshot. The rail only labels and orders the builds:
  // a held planned or queued slice is on the rail but has no checkout to read.
  const [lists, setLists] = useState<Lists>(() => ({ worktrees: cache.cached?.worktrees, milestoneWorktrees: cache.cached?.milestoneWorktrees }));
  const onLists = useCallback((next: Lists) => setLists(last => ({
    worktrees: next.worktrees ?? last.worktrees, milestoneWorktrees: next.milestoneWorktrees ?? last.milestoneWorktrees,
  })), []);
  const active = useMemo(() => {
    const live = new Set(lists.worktrees?.map(build => build.sliceId));
    return (work?.active ?? []).filter(slice => live.has(slice.sliceId));
  }, [work, lists.worktrees]);
  const gone = isGone(selected, lists);
  useEffect(() => {
    if (gone) select(WORKING);
  }, [gone]);
  // A build the rail does not list cannot be shown, though its selection is kept until the engine says it is gone.
  const hidden = selected.target === 'slice' && !active.some(slice => slice.sliceId === selected.sliceId);
  const [attempt, retry] = useState(0);
  return <SourceSubscription {...cache} key={attempt} projectId={projectId} active={active} milestones={lists.milestoneWorktrees ?? []}
    target={gone || hidden ? WORKING : selected} onTarget={select} onLists={onLists} refresh={() => retry(value => value + 1)} />;
}

type SourceSubscriptionProps = SourceCache & Omit<React.ComponentProps<typeof LeadSource>, 'source' | 'loadFullFile'>
  & { onLists: (lists: Lists) => void };

/** The `source` view's parameters for a pick: the primary checkout names none. */
function viewTarget(pick: SourcePick) {
  if (pick.target === 'slice') return { sliceId: pick.sliceId };
  return pick.target === 'milestone' ? { milestoneId: pick.milestoneId } : {};
}

function SourceSubscription({ cached, remember, onLists, ...props }: SourceSubscriptionProps) {
  const { projectId } = props;
  // Keep the first checkout subscription alive even if workRail offers a slice before its patch arrives.
  const [readingPrimary, setReadingPrimary] = useState(!cached && props.target.target === 'working');
  const target = readingPrimary ? WORKING : props.target;
  const primary = target.target === 'working';
  const entry = useView({ name: 'source', projectId, ...viewTarget(target) });
  // Reopening always starts on the project tree. Never substitute a slice's diff for it.
  const ready = entry.status === 'ready' && entry.value.source !== 'none' ? entry.value : null;
  useEffect(() => {
    if (!primary || entry.status === 'loading') return;
    if (ready) remember({ projectId, diff: ready });
    setReadingPrimary(false);
  }, [projectId, primary, entry.status, ready, remember]);
  // A failed read of an existing target still lists the checkouts, so Retry stays on it; a snapshot without a list changes nothing.
  const value = entry.status === 'ready' ? entry.value : undefined;
  useEffect(() => {
    if (value) onLists(value);
  }, [value, onLists]);
  const loadFullFile = useLoadFullFile(projectId, target);
  const fallback = primary ? cached : undefined;
  const source = entry.status === 'loading' ? fallback ?? 'loading' : ready ?? 'error';
  return <LeadSource {...props} target={target} cachedWorktree={cached?.worktree} loadFullFile={loadFullFile} source={source} />;
}

function Agents({ projectId, facts, leadChats, onOpenChat, onOpenAgent, onOpenSlice, onOpenPlaybook }: LeadRailProps & { facts: RailFacts }) {
  const onOpenWork = () => navigate(projectHref(projectId, 'work'));
  const onOpenReleases = () => navigate(projectHref(projectId, 'releases'));
  const { gates, ownerSlices, ownerPlaybooks, running, runningPlaybooks, otherAgents, queued, needCount } = facts;

  return (
    <>
      <div key={`${projectId}-${facts.loadingWork}`} aria-label="Agents" role="region" className="flex shrink-0 flex-col px-1 tabular-nums empty:hidden">
        <WorkGroup key={String(facts.loadingOwner)} title="Needs you" count={needCount}>
          {gates.map((release) => <GateRow key={release.releaseId} release={release} onOpenReleases={onOpenReleases} />)}
          {facts.needs.map((need) => (
            <NeedRow key={need.id} projectId={projectId} need={need} leadChat={leadChats.some((chat) => chat.sessionId === need.sessionId)} onOpenChat={onOpenChat} onOpenSlice={onOpenSlice} />
          ))}
          {ownerSlices.map((owned) => <SliceCard key={owned.slice.sliceId} {...owned} projectId={projectId} onOpenSlice={onOpenSlice} />)}
          {ownerPlaybooks.map((run) => <PlaybookRow key={run.runId} run={run} now={Date.now()} onOpenPlaybook={onOpenPlaybook} />)}
        </WorkGroup>
        <ActiveWork running={running} playbooks={runningPlaybooks} agents={otherAgents} ticking={facts.activeCount > 0} onOpenSlice={onOpenSlice} onOpenPlaybook={onOpenPlaybook} onOpenAgent={onOpenAgent} />
        <QueuedWork queued={queued} onOpenSlice={onOpenSlice} />
      </div>
      {!facts.liveCount && (facts.loading ? <Skeleton className="h-20 w-full" /> : (
        <EmptyState size="page" icon="users" title="All quiet"
          description="Active slices, playbooks, and agents appear here while they run."
          action={<Button size="sm" variant="outline" iconRight="arrow-right" onClick={onOpenWork}>Open Work</Button>} />
      ))}
    </>
  );
}

const waiting = (since: number): string => `waiting ${duration(Date.now() - since)}`;

/** A release waiting at its gate for the owner's go, reviewed on the Releases screen. */
function GateRow({ release, onOpenReleases }: { readonly release: Release; readonly onOpenReleases: () => void }) {
  return (
    <StatusRow
      layout="stacked"
      icon="rocket"
      code={release.milestoneCode}
      title={`Approve release ${release.version ?? plainTitle(release.milestoneTitle)}`}
      badge={<StatusBadge tone="needs_user">Gate</StatusBadge>}
      cue={waiting(release.updatedAt)}
      onClick={onOpenReleases}
    />
  );
}

interface NeedRowProps {
  readonly projectId: string;
  readonly need: Need;
  /** The need was raised in one of the Lead chats, so it opens there. */
  readonly leadChat: boolean;
  readonly onOpenChat: (sessionId: SessionId, target?: ChatJumpTarget) => void;
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** A chat asking the owner (opened in its Lead chat), or a slice waiting on them (opened in the slice slide-over). */
function NeedRow({ projectId, need, leadChat, onOpenChat, onOpenSlice }: NeedRowProps) {
  const socket = useTransport();
  const dismiss = useCardAction();
  const { sessionId, sliceId, itemId, ordinal } = need;
  const target = itemId !== undefined && ordinal !== undefined ? { itemId, ordinal } : undefined;
  // A chat ask raised outside the Lead chats has nowhere to open here, so its row stays inert rather than looking clickable.
  const open = sessionId !== null && leadChat ? () => onOpenChat(sessionId, target) : sliceId !== null ? () => onOpenSlice(sliceId) : undefined;
  const asks = sessionId !== null;
  return (
    <StatusRow
      layout="stacked"
      {...(asks ? { icon: 'message-square' as const } : { tone: 'needs_user' as const })}
      title={plainTitle(need.title)}
      {...(dismiss.error === null ? {} : { meta: <span role="alert" className="text-destructive">{dismiss.error}</span> })}
      badge={<StatusBadge tone="needs_user" icon={asks}>{asks ? 'Ask' : 'Waiting'}</StatusBadge>}
      cue={waiting(need.at)}
      {...(asks ? {
        actions: (
          <IconButton
            icon="x"
            label="Dismiss"
            variant="ghost"
            size="sm"
            disabled={dismiss.pending}
            onClick={(event) => {
              event.stopPropagation();
              dismiss.run(() => socket.call('chat.inbox', { op: 'dismiss', needId: need.id }, projectId));
            }}
          />
        ),
      } : {})}
      {...(open === undefined ? {} : { onClick: open })}
    />
  );
}
