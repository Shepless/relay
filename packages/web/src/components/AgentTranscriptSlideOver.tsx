import { useEffect, useMemo, useState } from 'react';
import { useTransport } from '../transport/react';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { plainTitle } from './display-subject';
import { ChatFeed } from './ChatFeed';
import { feedReads, useChatItems, type RunningAgent } from './lead-chat-state';
import { BrandIcon } from './relay/BrandIcon';
import { exactTokens, promptTokens } from './format-tokens';
import type { TurnMeta } from './chat-exchanges';
import { Icon } from './relay/Icon';
import { modelBrandOf } from './relay/brands';
import { StatusDot, type StatusTone } from './relay/Status';
import { Sheet } from './relay/Templates';
import { duration, type TranscriptAgent } from './SliceStepTrack';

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

const AGENT_STATE_TONE: Readonly<Record<RunningAgent['state'], StatusTone>> = { running: 'building', done: 'completed', failed: 'failed' };

/** No decision of a watched agent's is answered from here: each shows as settled. */
const NO_OPEN_NEEDS: ReadonlySet<string> = new Set();

interface AgentTranscriptSlideOverProps {
  readonly projectId: string;
  /** The agent shown, as the `chats` view last listed it, or null when the slide-over is closed. */
  readonly agent: TranscriptAgent | null;
  readonly onClose: () => void;
}

/**
 * One agent session's transcript, read-only, in an inspector sheet: its title, agent, how it stands and how long it has
 * worked, then its feed streaming live. There is no composer: the owner watches, Lead talks to it.
 */
export function AgentTranscriptSlideOver({ projectId, agent, onClose }: AgentTranscriptSlideOverProps) {
  return agent === null ? null : <TranscriptBody key={agent.sessionId} projectId={projectId} agent={agent} onClose={onClose} />;
}

function TurnTokens({ turn }: { readonly turn: TurnMeta }) {
  const tokens = promptTokens(turn) + turn.outputTokens;
  const complete = turn.telemetryQuality === 'full';
  if (!complete && tokens === 0) return null;
  return <span title="Latest turn including cached tokens">{complete ? '' : '≥'}{exactTokens(tokens)} tokens</span>;
}

function Telemetry({ agent, turn }: { readonly agent: RunningAgent; readonly turn: TurnMeta | undefined }) {
  const now = useNow(agent.state === 'running');
  const model = turn?.model || turn?.runner || agent.agent;
  return (
    <div className="flex w-full min-w-0 items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums md:gap-3">
      <span className="flex min-w-0 items-center gap-1.5 text-foreground">
        <BrandIcon name={modelBrandOf(model, turn?.runner ?? agent.agent)} size={14} />
        <span className="truncate" title={model}>{model}</span>
        {turn?.effort && <span className="shrink-0 capitalize">· {turn.effort}</span>}
      </span>
      {turn && <TurnTokens turn={turn} />}
      <span className="ml-auto flex items-center gap-1">
        <StatusDot tone={AGENT_STATE_TONE[agent.state]} /><span className="capitalize max-md:sr-only">{agent.state}</span>
        <Icon name="clock" size={14} />{elapsedOf(agent, now)}
      </span>
    </div>
  );
}

function TranscriptBack({ agent, onClose }: { readonly agent: TranscriptAgent; readonly onClose: () => void }) {
  const title = plainTitle(agent.title) || 'Transcript';
  const step = agent.stepName ? ` · ${plainTitle(agent.stepName)}` : '';
  return (
    <Button variant="ghost" icon="arrow-left" aria-label={`Back from ${title}${step}`} onClick={onClose}
      className="max-w-full px-0 text-sm text-primary hover:bg-transparent hover:underline max-md:min-h-11">
      <span className="truncate">{title}</span>
      {step && <span className="max-w-1/2 shrink-0 truncate capitalize">{step}</span>}
    </Button>
  );
}

function TranscriptBody({ projectId, agent, onClose }: { readonly projectId: string; readonly agent: TranscriptAgent; readonly onClose: () => void }) {
  const socket = useTransport();
  const stream = useChatItems(socket, projectId, agent.sessionId);
  const reads = useMemo(() => feedReads(socket, projectId, agent.sessionId), [socket, projectId, agent.sessionId]);
  const running = agent.state === 'running';
  const turnId = stream.newest?.turnId;
  const turn = turnId == null ? undefined : stream.turns.get(turnId);
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector"
      className="max-md:h-[92vh] border-hairline [&>header]:border-b [&>header]:border-hairline"
      title={<TranscriptBack agent={agent} onClose={onClose} />}
      badges={<Telemetry agent={agent} turn={turn} />}>
      <div className="flex h-full min-h-0 flex-col [&_article_p]:leading-relaxed [&_article_.bg-card_button[aria-expanded]]:w-full [&_article_.bg-card_button[aria-expanded]]:min-h-11 md:[&_article_.bg-card_button[aria-expanded]]:min-h-9">
        {stream.items.length > 0 ? (
          <ChatFeed items={stream.items} turns={stream.turns} running={running} openNeeds={NO_OPEN_NEEDS} author={agent.agent} readOnly actions={reads} history={stream} />
        ) : stream.caughtUp || stream.ended !== null ? (
          <p className="p-4 text-sm text-muted-foreground">Nothing said yet</p>
        ) : (
          <div aria-busy="true" aria-label="Loading transcript" className="p-4"><Skeleton className="shimmer h-20" /></div>
        )}
        {(stream.ended ?? stream.pageError) !== null && (
          <div role="alert" className="flex items-center gap-2 border-t border-hairline p-3 text-sm text-muted-foreground">
            <span className="min-w-0 flex-1">{stream.ended ?? stream.pageError}</span>
            {stream.ended !== null && (
              <Button size="sm" className="max-md:min-h-11" onClick={stream.retry}>
                Reconnect
              </Button>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
