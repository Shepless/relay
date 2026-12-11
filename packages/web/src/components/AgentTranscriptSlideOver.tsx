import { useEffect, useMemo, useState } from 'react';
import { useTransport } from '../transport/react';
import { Button } from '../ui/button';
import { StatusBadge } from '../ui/status-badge';
import { StatusDot } from '../ui/status-dot';
import { ChatFeed } from './ChatFeed';
import { feedReads, useChatItems, type RunningAgent } from './lead-chat-state';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { Sheet } from './relay/Templates';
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
  if (state === 'running') return <StatusDot tone="building" size="xs" label="Running" />;
  return (
    <StatusBadge tone={state === 'done' ? 'completed' : 'failed'} size="xs">
      {state}
    </StatusBadge>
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
 * One agent session's transcript, read-only, in an inspector sheet: its title, agent, how it stands and how long it has
 * worked, then its feed streaming live. There is no composer: the owner watches, Lead talks to it.
 */
export function AgentTranscriptSlideOver({ projectId, agent, onClose }: AgentTranscriptSlideOverProps) {
  return agent === null ? null : <TranscriptBody key={agent.sessionId} projectId={projectId} agent={agent} onClose={onClose} />;
}

function TranscriptBody({ projectId, agent, onClose }: { readonly projectId: string; readonly agent: RunningAgent; readonly onClose: () => void }) {
  const socket = useTransport();
  const stream = useChatItems(socket, projectId, agent.sessionId);
  const reads = useMemo(() => feedReads(socket, projectId, agent.sessionId), [socket, projectId, agent.sessionId]);
  const running = agent.state === 'running';
  const now = useNow(running);
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector" className="max-md:h-[92vh]" title={agent.title}
      badges={(
        <>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <BrandIcon name={brandOfProvider(agent.agent)} size={14} />
            <span className="truncate">{agent.agent}</span>
          </span>
          <AgentStateCue state={agent.state} />
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{elapsedOf(agent, now)}</span>
        </>
      )}>
      <div className="flex h-full min-h-0 flex-col">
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
    </Sheet>
  );
}
