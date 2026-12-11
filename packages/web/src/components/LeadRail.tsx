import type { RpcOutput, RunId, SessionId, SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { useLastReady, useView } from '../transport/react';
import { BELOW_MD, useMediaQuery, XL_UP } from '../ui/use-media-query';
import { RailGroup, RailNote } from './lead-rail-parts';
import { ActiveWork, PlaybookRow, QueuedWork, RecentWork, useRailWork, type RailPlaybook, type RailSlice, type RailWork } from './LeadRailWork';
import type { RunningAgent } from './lead-chat-state';
import { StatusRow } from './relay/Panel';
import { SLICE_STATUS_TONE, StatusBadge, workTypeFromSlug } from './relay/Status';
import { Rail, Sheet } from './relay/Templates';
import { Tabs } from './relay/Tabs';
import { duration } from './SliceStepTrack';

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];
type Release = RpcOutput<'release.list'>['releases'][number];
type Tab = 'live' | 'recent';

/** How many shipped releases Recent lists; the Releases screen has the rest. */
const RECENT_RELEASES = 3;

interface LeadRailProps {
  readonly projectId: string;
  readonly needs: readonly Need[] | null;
  /** The active Lead chats: a need raised in one of them opens it. */
  readonly leadChats: readonly ChatSummary[];
  readonly runningAgents: readonly RunningAgent[];
  readonly onOpenChat: (sessionId: SessionId) => void;
  /** Opens an agent's transcript, read-only, in the screen's agent slide-over. */
  readonly onOpenAgent: (agent: RunningAgent) => void;
  /** Opens a slice in the screen's live slice slide-over. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
  /** Opens a playbook run in the screen's live playbook slide-over. */
  readonly onOpenPlaybook: (runId: RunId) => void;
}

/**
 * The Lead rail, all work and no chats: Live (Needs you, Active, Queued) or Recent, docked beside the chat from `xl` up.
 * Narrower screens mount nothing, so no live `workRail`/`releases` subscription or timer runs for a rail nobody sees;
 * they open the same items in `LeadActivity`.
 */
export function LeadRail(props: LeadRailProps) {
  if (!useMediaQuery(XL_UP)) return null;
  return <DockedRail {...props} />;
}

function DockedRail(props: LeadRailProps) {
  const view = useRailView(props);
  return (
    <Rail side="right" aria-label="Lead panel" header={<Tabs variant="bar" items={view.tabs} value={view.tab} onValueChange={view.select} />}>
      {view.panel}
    </Rail>
  );
}

interface LeadActivityProps extends LeadRailProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** Below `xl`: the rail's items in an inspector Sheet, opened by the Activity button. Closed, it subscribes to nothing. */
export function LeadActivity({ open, ...props }: LeadActivityProps) {
  return open ? <OpenActivity {...props} /> : null;
}

function OpenActivity({ onOpenChange, onOpenChat, onOpenAgent, onOpenSlice, onOpenPlaybook, ...rail }: Omit<LeadActivityProps, 'open'>) {
  const phone = useMediaQuery(BELOW_MD);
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
      kind="inspector"
      title="Activity"
      below={<Tabs variant={phone ? 'equal' : 'row'} items={view.tabs} value={view.tab} onValueChange={view.select} />}
      className="max-md:h-[88%]"
    >
      <div className="flex flex-col gap-0.5 p-2">{view.panel}</div>
    </Sheet>
  );
}

const NO_RELEASES: readonly Release[] = [];
const NO_NEEDS: readonly Need[] = [];
const NO_SLICES: readonly RailSlice[] = [];
const NO_PLAYBOOKS: readonly RailPlaybook[] = [];

/** The rail's facts: what needs the owner, what runs and is queued, what just finished, with each tab's count. */
function useRailFacts(projectId: string, needList: readonly Need[] | null, agents: readonly RunningAgent[]) {
  const work = useRailWork(projectId);
  const releases = useLastReady(useView({ name: 'releases', projectId }))?.releases ?? NO_RELEASES;
  const gates = useMemo(() => releases.filter((release) => release.state === 'awaiting_gate'), [releases]);
  const shipped = useMemo(() => releases.filter((release) => release.state === 'released').slice(0, RECENT_RELEASES), [releases]);
  const needs = needList ?? NO_NEEDS;
  /** An owner-held slice a need already names is shown once, as that need. */
  const ownerSlices = useMemo(() => {
    const named = new Set(needs.map((need) => need.sliceId));
    return (work?.owner ?? NO_SLICES).filter(({ slice }) => !named.has(slice.sliceId));
  }, [needs, work]);
  const running = work?.running ?? NO_SLICES;
  const queued = work?.queued ?? NO_SLICES;
  const { ownerPlaybooks, runningPlaybooks, recentPlaybooks, otherAgents } = usePlaybookFacts(work, agents);
  const needCount = gates.length + needs.length + ownerSlices.length + ownerPlaybooks.length;
  return {
    work, gates, shipped, needs, ownerSlices, ownerPlaybooks, running, runningPlaybooks, otherAgents, queued, needCount,
    liveCount: needCount + running.length + runningPlaybooks.length + otherAgents.length + queued.length,
    recentCount: (work?.recent.length ?? 0) + recentPlaybooks.length + shipped.length,
    loading: needList === null || work === null,
  };
}

/** The rail's playbook runs by group, and the running agents that are not a playbook step (those show as their run). */
function usePlaybookFacts(work: RailWork | null, agents: readonly RunningAgent[]) {
  const otherAgents = useMemo(() => (work === null ? agents : agents.filter((agent) => !work.playbookSessions.has(agent.sessionId))), [agents, work]);
  return {
    ownerPlaybooks: work?.playbooks.owner ?? NO_PLAYBOOKS,
    runningPlaybooks: work?.playbooks.running ?? NO_PLAYBOOKS,
    recentPlaybooks: work?.playbooks.recent ?? NO_PLAYBOOKS,
    otherAgents,
  };
}

/** The tabs and the open tab's panel, shared by the docked rail and the Activity sheet. */
function useRailView({ projectId, needs, leadChats, runningAgents, onOpenChat, onOpenAgent, onOpenSlice, onOpenPlaybook }: LeadRailProps) {
  const [tab, setTab] = useState<Tab>('live');
  const facts = useRailFacts(projectId, needs, runningAgents);
  const onOpenWork = () => navigate(projectHref(projectId, 'work'));
  const onOpenReleases = () => navigate(projectHref(projectId, 'releases'));
  const { work, gates, ownerSlices, ownerPlaybooks, running, runningPlaybooks, otherAgents, queued, needCount } = facts;

  const live =
    facts.liveCount === 0 ? (
      facts.loading ? <Loading /> : <RailNote text="All quiet" onOpenWork={onOpenWork} />
    ) : (
      <>
        {needCount > 0 && (
          <RailGroup title="Needs you" count={needCount} tone="attention">
            {gates.map((release) => <GateRow key={release.releaseId} release={release} onOpenReleases={onOpenReleases} />)}
            {facts.needs.map((need) => (
              <NeedRow key={need.id} need={need} leadChat={leadChats.some((chat) => chat.sessionId === need.sessionId)} onOpenChat={onOpenChat} onOpenSlice={onOpenSlice} />
            ))}
            {ownerSlices.map((owned) => <OwnerSliceRow key={owned.slice.sliceId} {...owned} onOpenSlice={onOpenSlice} />)}
            {ownerPlaybooks.map((run) => <PlaybookRow key={run.runId} run={run} cue={waiting(run.updatedAt)} onOpenPlaybook={onOpenPlaybook} />)}
          </RailGroup>
        )}
        <ActiveWork running={running} playbooks={runningPlaybooks} agents={otherAgents} onOpenSlice={onOpenSlice} onOpenPlaybook={onOpenPlaybook} onOpenAgent={onOpenAgent} />
        <QueuedWork queued={queued} onOpenSlice={onOpenSlice} />
      </>
    );
  const recent = work === null ? <Loading /> : <RecentWork recent={work.recent} playbooks={work.playbooks.recent} shipped={facts.shipped} onOpenWork={onOpenWork} onOpenReleases={onOpenReleases} onOpenSlice={onOpenSlice} onOpenPlaybook={onOpenPlaybook} />;
  return {
    tab,
    select: (value: string) => setTab(value === 'recent' ? 'recent' : 'live'),
    tabs: [{ value: 'live', label: 'Live', count: facts.liveCount }, { value: 'recent', label: 'Recent', count: facts.recentCount }],
    panel: (
      <div role="tabpanel" aria-label={tab === 'live' ? 'Live' : 'Recent'} className="flex flex-col gap-3">
        {tab === 'live' ? live : recent}
      </div>
    ),
  };
}

const Loading = () => <p className="small px-2 py-3 text-muted-foreground">Loading…</p>;

const waiting = (since: number): string => `waiting ${duration(Date.now() - since)}`;

/** A release waiting at its gate for the owner's go, reviewed on the Releases screen. */
function GateRow({ release, onOpenReleases }: { readonly release: Release; readonly onOpenReleases: () => void }) {
  return (
    <StatusRow
      layout="stacked"
      icon="rocket"
      code={release.milestoneCode}
      title={`Approve release ${release.version ?? release.milestoneTitle}`}
      badge={<StatusBadge tone="needs_user">Gate</StatusBadge>}
      cue={waiting(release.updatedAt)}
      onClick={onOpenReleases}
    />
  );
}

/** A slice waiting on the owner that no need names (held at a gate, or for a decision only they can make). */
function OwnerSliceRow({ slice, status, onOpenSlice }: RailSlice & { readonly onOpenSlice: (sliceId: SliceId) => void }) {
  const tone = SLICE_STATUS_TONE[status.kind];
  return (
    <StatusRow
      layout="stacked"
      tone={tone}
      title={slice.title}
      workType={workTypeFromSlug(slice.workflowSlug)}
      badge={<StatusBadge tone={tone} icon={false}>{status.label}</StatusBadge>}
      meta={'reason' in status ? status.reason : undefined}
      onClick={() => onOpenSlice(slice.sliceId)}
    />
  );
}

interface NeedRowProps {
  readonly need: Need;
  /** The need was raised in one of the Lead chats, so it opens there. */
  readonly leadChat: boolean;
  readonly onOpenChat: (sessionId: SessionId) => void;
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** A chat asking the owner (opened in its Lead chat), or a slice waiting on them (opened in the slice slide-over). */
function NeedRow({ need, leadChat, onOpenChat, onOpenSlice }: NeedRowProps) {
  const { sessionId, sliceId } = need;
  // A chat ask raised outside the Lead chats has nowhere to open here, so its row stays inert rather than looking clickable.
  const open = sessionId !== null && leadChat ? () => onOpenChat(sessionId) : sliceId !== null ? () => onOpenSlice(sliceId) : undefined;
  const asks = sessionId !== null;
  return (
    <StatusRow
      layout="stacked"
      {...(asks ? { icon: 'message-square' as const } : { tone: 'needs_user' as const })}
      title={need.title}
      badge={<StatusBadge tone="needs_user" icon={asks}>{asks ? 'Ask' : 'Waiting'}</StatusBadge>}
      cue={waiting(need.at)}
      {...(open === undefined ? {} : { onClick: open })}
    />
  );
}
