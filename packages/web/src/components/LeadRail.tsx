import type { RpcOutput, SessionId, SliceId } from '@relay-v3/contract';
import { CircleAlert, MessageSquare, Rocket } from 'lucide-react';
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { projectHref } from '../layouts/nav';
import { useLastReady, useView } from '../transport/react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { SliceStatusDot, StatusDot } from '../ui/status-dot';
import { Cue, DisclosureRow, Section, Tile, type RailLink } from './lead-rail-parts';
import { ActiveWork, Quiet, QueuedWork, RecentWork, useRailWork, type RailSlice } from './LeadRailWork';
import type { RunningAgent } from './lead-chat-state';
import { duration } from './SliceStepTrack';

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];
type Release = RpcOutput<'release.list'>['releases'][number];
type Tab = 'live' | 'recent';

/** Where the rail sits beside the chat instead of sliding over it. */
const WIDE = '(min-width: 1280px)';
/** How many shipped releases Recent lists; the Releases screen has the rest. */
const RECENT_RELEASES = 3;

function subscribeWide(onChange: () => void): () => void {
  const query = typeof window.matchMedia === 'function' ? window.matchMedia(WIDE) : null;
  query?.addEventListener('change', onChange);
  return () => query?.removeEventListener('change', onChange);
}
const isWide = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia(WIDE).matches;

/**
 * Whether the Lead rail shows, and its one toggle: on a wide screen it sits beside the chat, open until the owner folds
 * it; on a narrower one (a phone at 390 px) it is a slide-over, closed until opened.
 */
export function useLeadRail() {
  const wide = useSyncExternalStore(subscribeWide, isWide, () => false);
  const [docked, setDocked] = useState(true);
  const [sheet, setSheet] = useState(false);
  const toggle = useCallback(() => (wide ? setDocked((open) => !open) : setSheet((open) => !open)), [wide]);
  return { wide, open: wide ? docked : sheet, toggle, setSheet };
}

interface LeadRailProps {
  readonly projectId: string;
  readonly rail: ReturnType<typeof useLeadRail>;
  readonly needs: readonly Need[] | null;
  /** The active Lead chats: a need raised in one of them opens it. */
  readonly leadChats: readonly ChatSummary[];
  readonly runningAgents: readonly RunningAgent[];
  readonly onOpenChat: (sessionId: SessionId) => void;
  /** Opens an agent's transcript, read-only, in the screen's agent slide-over. */
  readonly onOpenAgent: (agent: RunningAgent) => void;
  /** Opens a slice in the screen's live slice slide-over. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** The Lead rail, all work and no chats: Live (Needs you, Active, Queued) or Recent, beside a wide screen or slid over a narrow one. */
export function LeadRail(props: LeadRailProps) {
  const { rail } = props;
  if (rail.wide) {
    return rail.open ? (
      <aside aria-label="Lead panel" className="flex w-78 shrink-0 flex-col border-l bg-sidebar/40">
        <RailBody {...props} onNavigate={() => undefined} />
      </aside>
    ) : null;
  }
  return (
    <Sheet open={rail.open} onOpenChange={rail.setSheet}>
      <SheetContent side="right" className="gap-0 md:w-[85vw] md:max-w-sm">
        <SheetHeader>
          <SheetTitle>Lead panel</SheetTitle>
          <SheetDescription className="sr-only">What needs you, the work in flight and queued, and what just finished</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col">
          <RailBody {...props} onNavigate={() => rail.setSheet(false)} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

const NO_RELEASES: readonly Release[] = [];
const NO_NEEDS: readonly Need[] = [];
const NO_SLICES: readonly RailSlice[] = [];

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
  const needCount = gates.length + needs.length + ownerSlices.length;
  return {
    work, gates, shipped, needs, ownerSlices, running, queued, needCount,
    liveCount: needCount + running.length + agents.length + queued.length,
    recentCount: (work?.recent.length ?? 0) + shipped.length,
    loading: needList === null || work === null,
  };
}

function RailBody({ projectId, needs, leadChats, runningAgents, onOpenChat, onOpenAgent, onOpenSlice, onNavigate }: LeadRailProps & { readonly onNavigate: () => void }) {
  const [tab, setTab] = useState<Tab>('live');
  const facts = useRailFacts(projectId, needs, runningAgents);
  const go = <A extends unknown[]>(action: (...args: A) => void) => (...args: A) => {
    action(...args);
    onNavigate();
  };
  const openSlice = go(onOpenSlice);
  const workLink: RailLink = { label: 'Open Work', href: projectHref(projectId, 'work'), onClick: onNavigate };
  const releasesLink: RailLink = { label: 'Review', href: projectHref(projectId, 'releases'), onClick: onNavigate };
  const { work, gates, ownerSlices, running, queued, needCount } = facts;

  const live =
    facts.liveCount === 0 ? (
      facts.loading ? <Loading /> : <Quiet text="All quiet" link={workLink} />
    ) : (
      <>
        {needCount > 0 && (
          <Section title="Needs you" count={needCount} listClassName="ml-0.5 gap-0 border-l-2 border-status-needs-user">
            {gates.map((release) => <GateRow key={release.releaseId} release={release} review={releasesLink} />)}
            {facts.needs.map((need) => (
              <NeedRow key={need.id} need={need} leadChat={leadChats.some((chat) => chat.sessionId === need.sessionId)} onOpenChat={go(onOpenChat)} onOpenSlice={openSlice} />
            ))}
            {ownerSlices.map((owned) => <OwnerSliceRow key={owned.slice.sliceId} {...owned} onOpenSlice={openSlice} />)}
          </Section>
        )}
        <ActiveWork running={running} agents={runningAgents} onOpenSlice={openSlice} onOpenAgent={go(onOpenAgent)} />
        <QueuedWork queued={queued} onOpenSlice={openSlice} />
      </>
    );
  const recent = work === null ? <Loading /> : <RecentWork recent={work.recent} shipped={facts.shipped} workLink={workLink} releasesLink={releasesLink} onOpenSlice={openSlice} />;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pt-4 pb-3">
      <div role="tablist" aria-label="Rail view" className="flex gap-4.5 px-2 pb-3.5">
        <RailTab selected={tab === 'live'} onSelect={() => setTab('live')} label="Live" count={facts.liveCount} />
        <RailTab selected={tab === 'recent'} onSelect={() => setTab('recent')} label="Recent" count={facts.recentCount} />
      </div>
      <div role="tabpanel" aria-label={tab === 'live' ? 'Live' : 'Recent'} className="flex flex-col gap-5.5">
        {tab === 'live' ? live : recent}
      </div>
    </div>
  );
}

const Loading = () => <p className="px-2 py-3 text-[12.5px] text-muted-foreground">Loading…</p>;

/** One of the rail's two views, as a quiet underlined word and its count. */
function RailTab({ selected, onSelect, label, count }: { readonly selected: boolean; readonly onSelect: () => void; readonly label: string; readonly count: number }) {
  return (
    <Button
      type="button"
      role="tab"
      aria-selected={selected}
      variant="ghost"
      onClick={onSelect}
      className={cn(
        'h-auto rounded-none border-b-[1.5px] px-0 py-0.5 text-[12.5px] font-normal hover:bg-transparent',
        selected ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
      )}
    >
      {label}
      <span className="text-[11px] tabular-nums opacity-75">{count}</span>
    </Button>
  );
}

const NeedTile = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <Tile tone="needs" label={label}>
    {children}
  </Tile>
);

const waiting = (since: number): readonly [string, string] => ['Waiting', duration(Date.now() - since)];

/** A release waiting at its gate for the owner's go, reviewed on the Releases screen. */
function GateRow({ release, review }: { readonly release: Release; readonly review: RailLink }) {
  return (
    <DisclosureRow
      ruled
      icon={<NeedTile label="Release gate"><Rocket /></NeedTile>}
      title={`Approve release ${release.version ?? release.milestoneTitle}`}
      cue={<Cue dot={<StatusDot tone="needs_user" size="xs" />}>Gate</Cue>}
      facts={[['Milestone', release.milestoneCode === null ? release.milestoneTitle : `${release.milestoneCode} · ${release.milestoneTitle}`], waiting(release.updatedAt)]}
      links={[review]}
    />
  );
}

/** A slice waiting on the owner that no need names (held at a gate, or for a decision only they can make). */
function OwnerSliceRow({ slice, status, onOpenSlice }: RailSlice & { readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <DisclosureRow
      ruled
      icon={<NeedTile label="Waiting on you"><CircleAlert /></NeedTile>}
      title={slice.title}
      cue={<Cue dot={<SliceStatusDot kind={status.kind} size="xs" />}>{status.label}</Cue>}
      facts={[['Why', 'reason' in status ? status.reason : status.label]]}
      links={[{ label: 'Open slice', onClick: () => onOpenSlice(slice.sliceId) }]}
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
  const links: RailLink[] = [];
  if (sessionId !== null && leadChat) links.push({ label: 'Open chat', onClick: () => onOpenChat(sessionId) });
  if (sliceId !== null) links.push({ label: 'Open slice', onClick: () => onOpenSlice(sliceId) });
  const asks = sessionId !== null;
  return (
    <DisclosureRow
      ruled
      icon={<NeedTile label={asks ? 'Question' : 'Waiting on you'}>{asks ? <MessageSquare /> : <CircleAlert />}</NeedTile>}
      title={need.title}
      cue={<Cue dot={<StatusDot tone="needs_user" size="xs" />}>{asks ? 'Ask' : 'Waiting'}</Cue>}
      facts={[waiting(need.at)]}
      links={links}
    />
  );
}
