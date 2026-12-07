import type { RpcOutput } from '@relay-v3/contract';
import { Minimize2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import type { TurnMeta } from './chat-exchanges';

/** How full a chat's context window is, as its runtime last reported it. */
export type ContextUse = NonNullable<RpcOutput<'chat.item'>['context']>;

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const EXACT = new Intl.NumberFormat('en');
const WARNING_PERCENT = 70;
const DESTRUCTIVE_PERCENT = 90;
const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * The chat's context use: the latest turn that reported one (the stream's `turnMeta`), else what `chat.item` read when
 * the chat opened; null when neither reported any. A turn with no telemetry quality is taken as partial, never as exact.
 */
export function latestContext(turns: ReadonlyMap<number, TurnMeta>, read: ContextUse | null): ContextUse | null {
  let latest: ContextUse | null = null;
  let latestTurn = -1;
  for (const meta of turns.values()) {
    if (meta.contextUsed === null || meta.contextSize === null || meta.turnId < latestTurn) continue;
    latestTurn = meta.turnId;
    latest = { used: meta.contextUsed, size: meta.contextSize, quality: meta.telemetryQuality ?? 'partial' };
  }
  return latest ?? read;
}

type Level = 'neutral' | 'warning' | 'destructive';
const level = (percent: number): Level => (percent >= DESTRUCTIVE_PERCENT ? 'destructive' : percent >= WARNING_PERCENT ? 'warning' : 'neutral');
const TONE: Record<Level, string> = { neutral: 'text-muted-foreground', warning: 'text-warning', destructive: 'text-destructive' };

interface ContextMeterProps {
  readonly context: ContextUse | null;
  /** Lead is replying: Compact waits until it is done. */
  readonly running: boolean;
  readonly onCompact: () => Promise<unknown>;
}

/**
 * A small ring in the composer's toolbar filling as the chat's context window does: quiet below 70%, warning from 70%,
 * destructive from 90%. Hovering shows the exact tokens and a Compact action; a tap pins them open until tapped again,
 * Escape or a tap elsewhere. Nothing shows when the runtime reported no context window: it is never guessed.
 */
export function ContextMeter({ context, running, onCompact }: ContextMeterProps) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (context === null || context.size <= 0) return null;
  const percent = Math.min(100, Math.round((context.used / context.size) * 100));
  const shown = level(percent);
  const approx = context.quality === 'partial' ? ' · approx.' : '';
  const compact = () => {
    setCompacting(true);
    // the screen says why it failed; the meter only stops waiting
    onCompact().then(
      () => setCompacting(false),
      () => setCompacting(false),
    );
  };
  return (
    <Tooltip open={hovered || pinned} onOpenChange={setHovered}>
      <TooltipTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          className={cn('size-8', TONE[shown])}
          aria-label={`Context ${percent}% used`}
          aria-expanded={pinned}
          data-context-meter={shown}
          onClick={() => setPinned(!pinned)}
        >
          <svg viewBox="0 0 18 18" className="size-4 -rotate-90" aria-hidden="true">
            <circle cx="9" cy="9" r={RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth="2" />
            <circle cx="9" cy="9" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={CIRCUMFERENCE} strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)} />
          </svg>
        </Button>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        onEscapeKeyDown={() => setPinned(false)}
        onPointerDownOutside={(event) => !trigger.current?.contains(event.target as Node) && setPinned(false)}
        className="flex flex-col items-start gap-1.5"
      >
        <span data-context-summary>
          {COMPACT.format(context.used).toLowerCase()} of {COMPACT.format(context.size).toLowerCase()} tokens ({percent}%){approx}
        </span>
        <span className="tabular-nums opacity-80">
          {EXACT.format(context.used)} of {EXACT.format(context.size)}
        </span>
        <Button size="sm" variant="secondary" className="h-7" disabled={running || compacting} onClick={compact}>
          <Minimize2 /> {compacting ? 'Compacting…' : 'Compact'}
        </Button>
      </TooltipContent>
    </Tooltip>
  );
}
