import { isInFlight, needsOwner, sliceStatusOf, type RpcOutput, type SessionId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { Bot, CircleAlert, CirclePause, MessagesSquare, SquareKanban } from 'lucide-react';
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { cn } from '../ui/cn';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { AgentStateCue, elapsedOf, useNow } from './AgentTranscriptSlideOver';
import type { RunningAgent } from './lead-chat-state';
import { SLICE_STATUS_DOT, SliceStatusBadge } from './WorkTypeBadge';

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];
type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];
interface RailSlice { readonly slice: PlanSlice; readonly status: SliceStatus }
interface RailSlices { readonly owner: readonly RailSlice[]; readonly active: readonly RailSlice[]; readonly held: readonly RailSlice[] }

/** The roadmap's slices that belong on the rail, sorted in one pass by their one status: the owner's, in flight, or held. */
function railSlicesOf(plan: RpcOutput<'roadmap.get'> | null): RailSlices {
  const owner: RailSlice[] = [];
  const active: RailSlice[] = [];
  const held: RailSlice[] = [];
  for (const milestone of plan?.milestones ?? []) {
    for (const slice of milestone.slices) {
      const status = sliceStatusOf({ state: slice.state, hold: slice.hold ?? null, nextRetryAt: slice.nextRetryAt ?? null });
      if (needsOwner(status)) owner.push({ slice, status });
      else if (isInFlight(status)) active.push({ slice, status });
      else if (status.kind === 'stopped' || status.kind === 'held') held.push({ slice, status });
    }
  }
  return { owner, active, held };
}

/** Where the rail sits beside the chat instead of sliding over it. */
const WIDE = '(min-width: 1280px)';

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
  readonly leadChats: readonly ChatSummary[];
  readonly runningAgents: readonly RunningAgent[];
  readonly opened: SessionId | null;
  readonly onOpenChat: (sessionId: SessionId) => void;
  /** Opens an agent's transcript, read-only, in the screen's agent slide-over. */
  readonly onOpenAgent: (agent: RunningAgent) => void;
  /** Opens a slice in the screen's live slice slide-over. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** The Lead rail: Needs you, Active and Held slices, Running and Earlier chats, docked on a wide screen or slid over a narrow one. */
export function LeadRail(props: LeadRailProps) {
  const { rail } = props;
  if (rail.wide) {
    return rail.open ? (
      <aside aria-label="Lead panel" className="flex w-72 shrink-0 flex-col overflow-y-auto border-l bg-sidebar/40">
        <RailBody {...props} onNavigate={() => undefined} />
      </aside>
    ) : null;
  }
  return (
    <Sheet open={rail.open} onOpenChange={rail.setSheet}>
      <SheetContent side="right" className="w-[85vw] gap-0 sm:max-w-sm">
        <SheetHeader>
          <SheetTitle>Lead panel</SheetTitle>
          <SheetDescription className="sr-only">What needs you, active and held slices, working agents and other chats</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <RailBody {...props} onNavigate={() => rail.setSheet(false)} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function RailBody({ projectId, needs, leadChats, runningAgents, opened, onOpenChat, onOpenAgent, onOpenSlice, onNavigate }: LeadRailProps & { readonly onNavigate: () => void }) {
  const leadIds = useMemo(() => new Set(leadChats.map((chat) => chat.sessionId)), [leadChats]);
  const go = (action: () => void) => () => {
    action();
    onNavigate();
  };
  /** Where a need leads: its Lead chat, else its slice; a need raised in a side chat has nowhere to open here. */
  const openNeed = (need: Need): (() => void) | undefined => {
    const { sessionId, sliceId } = need;
    if (sessionId !== null && leadIds.has(sessionId)) return go(() => onOpenChat(sessionId));
    if (sliceId !== null) return go(() => onOpenSlice(sliceId));
    return undefined;
  };
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  const slices = useMemo(() => railSlicesOf(plan), [plan]);
  /** An owner-held slice a need already names is shown once, as that need. */
  const ownerSlices = useMemo(() => {
    const named = new Set((needs ?? []).map((need) => need.sliceId));
    return slices.owner.filter(({ slice }) => !named.has(slice.sliceId));
  }, [needs, slices.owner]);
  const openSlice = (sliceId: SliceId) => go(() => onOpenSlice(sliceId));
  const needCount = (needs?.length ?? 0) + ownerSlices.length;
  return (
    <div className="flex flex-col gap-5 p-3 pt-4">
      <Section title="Needs you" count={needCount} empty={needs === null || plan === null ? 'Loading…' : 'Nothing waits on you'}>
        {(needs ?? []).map((need) => (
          <Row key={need.id} icon={<CircleAlert className="text-warning" />} label={need.title} onClick={openNeed(need)} />
        ))}
        {ownerSlices.map(({ slice, status }) => (
          <Row key={slice.sliceId} icon={<CircleAlert className="text-warning" />} label={slice.title} status={<SliceStatusBadge status={status} className={CUE} />} onClick={openSlice(slice.sliceId)} />
        ))}
      </Section>
      <Section title="Active" count={slices.active.length} empty={plan === null ? 'Loading…' : 'No slice is being built'}>
        {slices.active.map(({ slice, status }) => (
          <Row key={slice.sliceId} icon={<SquareKanban className="text-info" />} label={slice.title} status={<ActiveCue status={status} />} onClick={openSlice(slice.sliceId)} />
        ))}
      </Section>
      {slices.held.length > 0 && (
        <Section title="Held" count={slices.held.length} empty="">
          {slices.held.map(({ slice, status }) => (
            <Row
              key={slice.sliceId}
              icon={<CirclePause />}
              label={slice.title}
              detail={heldReason(slice, status)}
              status={<SliceStatusBadge status={status} className={CUE} />}
              onClick={openSlice(slice.sliceId)}
            />
          ))}
        </Section>
      )}
      <Running agents={runningAgents} onOpen={(agent) => go(() => onOpenAgent(agent))()} />
      <Section title="Earlier chats" count={leadChats.length} empty="No chats yet">
        {leadChats.map((chat) => (
          <Row
            key={chat.sessionId}
            icon={<MessagesSquare />}
            label={chat.title || 'Untitled chat'}
            current={chat.sessionId === opened}
            live={chat.state === 'running'}
            unread={chat.unread === true}
            onClick={go(() => onOpenChat(chat.sessionId))}
          />
        ))}
      </Section>
    </div>
  );
}

/** A held slice's own words on why, shown only when they say more than its badge. */
function heldReason(slice: PlanSlice, status: SliceStatus): ReactNode {
  const reason = slice.hold?.reason.trim();
  return reason && reason !== status.label ? <span className="min-w-0 truncate">{reason}</span> : undefined;
}

/** A status badge sized for a rail row. */
const CUE = 'px-1.5 py-0 text-[10px]';

/** An in-flight slice's cue: a pulsing dot while it is built, a calm badge while it waits to retry. */
function ActiveCue({ status }: { readonly status: SliceStatus }) {
  if (status.kind === 'building') return <span aria-label={status.label} className={cn('size-1.5 shrink-0 rounded-full', SLICE_STATUS_DOT.building)} />;
  return <SliceStatusBadge status={status} className={CUE} />;
}

/** The agents working for Lead (workers, consults, side chats), each opening its transcript; slice builds show under Active. */
function Running({ agents, onOpen }: { readonly agents: readonly RunningAgent[]; readonly onOpen: (agent: RunningAgent) => void }) {
  const now = useNow(agents.some((agent) => agent.state === 'running'));
  return (
    <Section title="Running" count={agents.length} empty="No agents are working">
      {agents.map((agent) => (
        <Row
          key={agent.sessionId}
          icon={<Bot />}
          label={agent.title}
          detail={
            <>
              {agent.title !== agent.agent && <span className="min-w-0 truncate">{agent.agent}</span>}
              <span className="shrink-0 tabular-nums">{elapsedOf(agent, now)}</span>
            </>
          }
          status={<AgentStateCue state={agent.state} />}
          onClick={() => onOpen(agent)}
        />
      ))}
    </Section>
  );
}

function Section({ title, count, empty, children }: { readonly title: string; readonly count: number; readonly empty: string; readonly children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h2 className="flex items-center gap-2 px-2 text-xs font-medium text-muted-foreground">
        {title}
        {count > 0 && (
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
            {count}
          </Badge>
        )}
      </h2>
      {count === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground/70">{empty}</p> : <ul className="flex flex-col gap-0.5">{children}</ul>}
    </section>
  );
}

interface RowProps {
  readonly icon: ReactNode;
  readonly label: string;
  /** A second line under the label, for a row with more to say than fits beside it. */
  readonly detail?: ReactNode;
  readonly live?: boolean;
  /** How the row's work stands, in place of the plain live dot. */
  readonly status?: ReactNode;
  readonly current?: boolean;
  readonly unread?: boolean;
  readonly onClick?: (() => void) | undefined;
}

function Row({ icon, label, detail, live = false, status, current = false, unread = false, onClick }: RowProps) {
  const body = (
    <>
      <span className="text-muted-foreground [&>svg]:size-3.5">{icon}</span>
      <RowLabel label={label} detail={detail} />
      {status ?? (live && <AgentStateCue state="running" />)}
      {unread && <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
    </>
  );
  const className = cn('flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm', detail === undefined ? 'h-8' : 'py-1.5', current && 'bg-accent text-accent-foreground');
  return (
    <li>
      {onClick === undefined ? (
        <div className={className}>{body}</div>
      ) : (
        <button type="button" aria-current={current || undefined} onClick={onClick} className={cn(className, 'cursor-pointer outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50')}>
          {body}
        </button>
      )}
    </li>
  );
}

/** A row's label, on one line, or over its `detail` line when it has one. */
function RowLabel({ label, detail }: Pick<RowProps, 'label' | 'detail'>) {
  if (detail === undefined) return <span className="min-w-0 flex-1 truncate">{label}</span>;
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{label}</span>
      <span className="flex min-w-0 gap-1.5 text-[11px] text-muted-foreground">{detail}</span>
    </span>
  );
}
