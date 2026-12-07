import type { RpcOutput, SessionId, SliceId } from '@relay-v3/contract';
import { Bot, CircleAlert, MessagesSquare, SquareKanban } from 'lucide-react';
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { cn } from '../ui/cn';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { useOpenSlice } from './SliceCard';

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
  readonly sideChats: readonly ChatSummary[];
  readonly opened: SessionId | null;
  readonly onOpenChat: (sessionId: SessionId) => void;
  readonly loadSlicePlan: (sliceId: SliceId) => Promise<string>;
}

/** The Lead rail: Needs you, Active slices, Side chats and Earlier chats, docked on a wide screen or slid over a narrow one. */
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
          <SheetDescription className="sr-only">What needs you, active slices and other chats</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <RailBody {...props} onNavigate={() => rail.setSheet(false)} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function RailBody({ projectId, needs, leadChats, sideChats, opened, onOpenChat, loadSlicePlan, onNavigate }: LeadRailProps & { readonly onNavigate: () => void }) {
  const openSlice = useOpenSlice(loadSlicePlan);
  const leadIds = useMemo(() => new Set(leadChats.map((chat) => chat.sessionId)), [leadChats]);
  const go = (action: () => void) => () => {
    action();
    onNavigate();
  };
  /** Where a need leads: its Lead chat, else its slice; a need raised in a side chat has nowhere to open here. */
  const openNeed = (need: Need): (() => void) | undefined => {
    const { sessionId, sliceId } = need;
    if (sessionId !== null && leadIds.has(sessionId)) return go(() => onOpenChat(sessionId));
    if (sliceId !== null) return go(() => openSlice(sliceId, need.title));
    return undefined;
  };
  return (
    <div className="flex flex-col gap-5 p-3 pt-4">
      <Section title="Needs you" count={needs?.length ?? 0} empty={needs === null ? 'Loading…' : 'Nothing waits on you'}>
        {(needs ?? []).map((need) => (
          <Row key={need.id} icon={<CircleAlert className="text-warning" />} label={need.title} onClick={openNeed(need)} />
        ))}
      </Section>
      <ActiveSlices projectId={projectId} onOpen={(sliceId, title) => go(() => openSlice(sliceId, title))()} />
      <Section title="Side chats" count={sideChats.length} empty="No other agents are talking">
        {sideChats.map((chat) => (
          <Row key={chat.sessionId} icon={<Bot />} label={chat.title || 'Untitled chat'} hint={chat.role} live={chat.state === 'running'} />
        ))}
      </Section>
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

const ACTIVE = new Set(['active', 'awaiting_gate']);

/** The slices being built now, read from the roadmap only while the rail shows. */
function ActiveSlices({ projectId, onOpen }: { readonly projectId: string; readonly onOpen: (sliceId: SliceId, title: string) => void }) {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  const slices = useMemo(() => (plan === null ? [] : plan.milestones.flatMap((milestone) => milestone.slices.filter((slice) => ACTIVE.has(slice.state)))), [plan]);
  return (
    <Section title="Active slices" count={slices.length} empty={plan === null ? 'Loading…' : 'No slice is being built'}>
      {slices.map((slice) => (
        <Row
          key={slice.sliceId}
          icon={<SquareKanban className="text-info" />}
          label={slice.title}
          hint={slice.state === 'awaiting_gate' ? 'checking' : undefined}
          live={slice.state === 'active'}
          onClick={() => onOpen(slice.sliceId, slice.title)}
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
  readonly hint?: string | undefined;
  readonly live?: boolean;
  readonly current?: boolean;
  readonly unread?: boolean;
  readonly onClick?: (() => void) | undefined;
}

function Row({ icon, label, hint, live = false, current = false, unread = false, onClick }: RowProps) {
  const body = (
    <>
      <span className="text-muted-foreground [&>svg]:size-3.5">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint !== undefined && <span className="shrink-0 text-[11px] text-muted-foreground">{hint}</span>}
      {live && <span aria-label="Running" className="size-1.5 shrink-0 animate-pulse rounded-full bg-success" />}
      {unread && <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
    </>
  );
  const className = cn('flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm', current && 'bg-accent text-accent-foreground');
  return (
    <li>
      {onClick === undefined ? (
        <div className={className}>{body}</div>
      ) : (
        <button type="button" aria-current={current || undefined} onClick={onClick} className={cn(className, 'outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50')}>
          {body}
        </button>
      )}
    </li>
  );
}
