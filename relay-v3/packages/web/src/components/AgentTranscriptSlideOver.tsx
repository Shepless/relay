import { useEffect, useMemo, useState } from 'react';
import { useTransport } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { ChatFeed } from './ChatFeed';
import { feedReads, useChatItems, type RunningAgent } from './lead-chat-state';
import { duration } from './SliceStepTrack';

/**
 * Now, once a second while `ticking` (a running agent is shown), so its elapsed time counts up on screen. Only the
 * clock ticks: what the agents are doing still arrives by view patch, never by asking again.
 */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/** How long an agent has worked: until now while it runs, until it ended once it has. */
export const elapsedOf = (agent: RunningAgent, now: number): string => duration((agent.endedAt ?? now) - agent.startedAt);

/** How an agent stands: a pulsing dot while it runs, else `done` or `failed`. */
export function AgentStateCue({ state }: { readonly state: RunningAgent['state'] }) {
  if (state === 'running') return <span aria-label="Running" className="size-1.5 shrink-0 animate-pulse rounded-full bg-success" />;
  return (
    <Badge variant={state === 'done' ? 'success' : 'destructive'} className="px-1.5 py-0 text-[10px]">
      {state}
    </Badge>
  );
}

/** No decision of a watched agent's is answered from here: each shows as settled. */
const NO_OPEN_NEEDS: ReadonlySet<string> = new Set();

interface AgentTranscriptSlideOverProps {
  readonly projectId: string;
  /** The agent shown, as the `chats` view last listed it, or null when the slide-over is closed. */
  readonly agent: RunningAgent | null;
  readonly onClose: () => void;
}

/**
 * One agent session's transcript, read-only, in a slide-over: its title, agent, how it stands and how long it has
 * worked, then its feed streaming live. There is no composer: the owner watches, Lead talks to it.
 */
export function AgentTranscriptSlideOver({ projectId, agent, onClose }: AgentTranscriptSlideOverProps) {
  return (
    <Sheet open={agent !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-xl">
        {agent !== null && <TranscriptBody key={agent.sessionId} projectId={projectId} agent={agent} />}
      </SheetContent>
    </Sheet>
  );
}

function TranscriptBody({ projectId, agent }: { readonly projectId: string; readonly agent: RunningAgent }) {
  const socket = useTransport();
  const stream = useChatItems(socket, projectId, agent.sessionId);
  const reads = useMemo(() => feedReads(socket, projectId, agent.sessionId), [socket, projectId, agent.sessionId]);
  const running = agent.state === 'running';
  const now = useNow(running);
  return (
    <>
      <SheetHeader className="border-b pr-12">
        <SheetTitle className="truncate">{agent.title}</SheetTitle>
        <SheetDescription className="flex min-w-0 items-center gap-2">
          {agent.title !== agent.agent && <span className="truncate">{agent.agent}</span>}
          <AgentStateCue state={agent.state} />
          <span className="shrink-0 tabular-nums">{elapsedOf(agent, now)}</span>
        </SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        {stream.items.length > 0 ? (
          <ChatFeed items={stream.items} turns={stream.turns} running={running} openNeeds={NO_OPEN_NEEDS} author={agent.agent} readOnly actions={reads} history={stream} />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{stream.caughtUp || stream.ended !== null ? 'Nothing said yet' : 'Loading…'}</p>
        )}
        {(stream.ended ?? stream.pageError) !== null && (
          <div role="alert" className="flex items-center gap-2 border-t p-3 text-sm text-muted-foreground">
            <span className="min-w-0 flex-1">{stream.ended ?? stream.pageError}</span>
            {stream.ended !== null && (
              <Button size="sm" variant="outline" onClick={stream.retry}>
                Reconnect
              </Button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
