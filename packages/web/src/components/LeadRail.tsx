import type { RpcOutput, SessionId, SliceId } from '@relay-v3/contract';
import { Bot, CircleAlert } from 'lucide-react';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { SliceStatusBadge } from '../ui/status-badge';
import { AgentStateCue, elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { Row, Section } from './lead-rail-parts';
import { LeadRailChats } from './LeadRailChats';
import { LeadRailWork, useRailWork } from './LeadRailWork';
import type { RunningAgent } from './lead-chat-state';

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];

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
  /** The chat list has arrived. */
  readonly chatsKnown: boolean;
  readonly runningAgents: readonly RunningAgent[];
  readonly opened: SessionId | null;
  readonly onOpenChat: (sessionId: SessionId) => void;
  /** A chat was archived or deleted: the screen leaves it if it is open. */
  readonly onLeaveChat: (sessionId: SessionId) => void;
  /** Starts a new chat from the docked Chats bar's `+`. */
  readonly onNewChat?: () => void;
  /** Opens an agent's transcript, read-only, in the screen's agent slide-over. */
  readonly onOpenAgent: (agent: RunningAgent) => void;
  /** Opens a slice in the screen's live slice slide-over. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** The Lead rail: Needs you, Live work and Agents, then the docked Chats bar at its foot, beside a wide screen or slid over a narrow one. */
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
          <SheetDescription className="sr-only">What needs you, live work, working agents and other chats</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col">
          <RailBody {...props} onNavigate={() => rail.setSheet(false)} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function RailBody({ projectId, needs, leadChats, chatsKnown, runningAgents, opened, onOpenChat, onLeaveChat, onNewChat, onOpenAgent, onOpenSlice, onNavigate }: LeadRailProps & { readonly onNavigate: () => void }) {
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
  const work = useRailWork(projectId);
  /** An owner-held slice a need already names is shown once, as that need. */
  const ownerSlices = useMemo(() => {
    const named = new Set((needs ?? []).map((need) => need.sliceId));
    return (work?.owner ?? []).filter(({ slice }) => !named.has(slice.sliceId));
  }, [needs, work]);
  const openSlice = (sliceId: SliceId) => go(() => onOpenSlice(sliceId));
  const needCount = (needs?.length ?? 0) + ownerSlices.length;
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-3 pt-4">
        <Section title="Needs you" count={needCount} empty={needs === null || work === null ? 'Loading…' : 'Nothing waits on you'}>
          {(needs ?? []).map((need) => (
            <Row key={need.id} icon={<CircleAlert className="text-warning" />} label={need.title} onClick={openNeed(need)} />
          ))}
          {ownerSlices.map(({ slice, status }) => (
            <Row key={slice.sliceId} icon={<CircleAlert className="text-warning" />} label={slice.title} status={<SliceStatusBadge status={status} size="xs" />} onClick={openSlice(slice.sliceId)} />
          ))}
        </Section>
        <LeadRailWork work={work} onOpenSlice={(sliceId) => openSlice(sliceId)()} />
        <Agents agents={runningAgents} onOpen={(agent) => go(() => onOpenAgent(agent))()} />
      </div>
      <LeadRailChats
        projectId={projectId}
        leadChats={leadChats}
        known={chatsKnown}
        opened={opened}
        onOpenChat={(sessionId) => go(() => onOpenChat(sessionId))()}
        onLeaveChat={onLeaveChat}
        {...(onNewChat === undefined ? {} : { onNewChat: go(onNewChat) })}
      />
    </>
  );
}

/** The agents working for Lead (workers, consults, side chats), each opening its transcript; slice builds show under Live work. */
function Agents({ agents, onOpen }: { readonly agents: readonly RunningAgent[]; readonly onOpen: (agent: RunningAgent) => void }) {
  const now = useNow(agents.some((agent) => agent.state === 'running'));
  return (
    <Section title="Agents" count={agents.length} empty="No agents are working">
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
