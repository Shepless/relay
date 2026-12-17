import type { RpcOutput } from '@relay-v3/contract';
import { Minimize2 } from 'lucide-react';
import { useState } from 'react';
import { Button as UiButton } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger, useHoverPopover } from '../ui/popover';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import type { TurnMeta } from './chat-exchanges';
import { compactTokens, exactTokens, promptTokens } from './format-tokens';
import { Button } from './relay/Button';

/** How full a chat's context window is, as its runtime last reported it. */
export type ContextUse = NonNullable<RpcOutput<'chat.item'>['context']>;
/** A chat's cumulative usage across every model it has run on. */
export type ThreadUsage = NonNullable<RpcOutput<'chat.item'>['threadUsage']>;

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
  /** Totals across every model the thread ran on; shown in the popover once the thread has any turn. */
  readonly threadUsage?: ThreadUsage | undefined;
  /** Opens the usage summary; the action shows only with `threadUsage`. */
  readonly onOpenUsage?: () => void;
}

const modelLabel = (entry: ThreadUsage['byModel'][number]): string => entry.model ?? entry.runner;

/** The thread's token totals, one line per model: what the popover adds beside the current window's use. */
function ThreadTotals({ usage, onOpenUsage }: { readonly usage: ThreadUsage; readonly onOpenUsage: (() => void) | undefined }) {
  const approx = usage.hasPartialTelemetry ? ' · approx.' : '';
  return (
    <div data-thread-usage className="flex w-full flex-col gap-1 border-t pt-1.5">
      <span className="caption text-muted-foreground">
        Thread total · {compactTokens(promptTokens({ inputTokens: usage.totalInputTokens, cacheReadTokens: usage.totalCacheReadTokens, cacheWriteTokens: usage.totalCacheWriteTokens }))} in / {compactTokens(usage.totalOutputTokens)} out{approx}
      </span>
      <ul className="caption flex flex-col gap-0.5">
        {usage.byModel.map((entry) => (
          <li key={`${entry.runner}/${entry.model ?? ''}`} className="flex min-w-0 justify-between gap-3">
            <span className="min-w-0 truncate">{modelLabel(entry)}</span>
            <span className="whitespace-nowrap tabular-nums text-muted-foreground">
              {compactTokens(promptTokens(entry))} in / {compactTokens(entry.outputTokens)} out
            </span>
          </li>
        ))}
      </ul>
      {onOpenUsage !== undefined && (
        <Button size="sm" variant="ghost" onClick={onOpenUsage}>
          View usage
        </Button>
      )}
    </div>
  );
}

/**
 * A small ring in the composer's toolbar filling as the chat's context window does: quiet below 70%, warning from 70%,
 * destructive from 90%. Hovering shows the exact tokens and a Compact action; a tap pins them open (Compact focused)
 * until tapped again, Escape or a tap elsewhere. Nothing shows when the runtime reported no context window: it is never guessed.
 */
export function ContextMeter({ context, running, onCompact, threadUsage, onOpenUsage }: ContextMeterProps) {
  const popover = useHoverPopover();
  const phone = useMediaQuery(BELOW_MD);
  const [compacting, setCompacting] = useState(false);
  if (context === null || context.size <= 0) return null;
  const percent = Math.min(100, Math.round((context.used / context.size) * 100));
  const shown = level(percent);
  const approx = context.quality === 'partial' ? ' · approx.' : '';
  // the usage summary takes over: a pinned popover would otherwise stay open over it
  const openUsage = onOpenUsage === undefined ? undefined : () => {
    popover.root.onOpenChange(false);
    onOpenUsage();
  };
  const compact = () => {
    setCompacting(true);
    // the screen says why it failed; the meter only stops waiting
    onCompact().then(
      () => setCompacting(false),
      () => setCompacting(false),
    );
  };
  return (
    <Popover {...popover.root}>
      <PopoverTrigger asChild {...popover.trigger}>
        <UiButton
          variant="ghost"
          size={phone ? 'icon-touch' : 'icon-md'}
          className={TONE[shown]}
          aria-label={`Context ${percent}% used`}
          data-context-meter={shown}
        >
          <svg viewBox="0 0 18 18" className="size-[18px] -rotate-90" aria-hidden="true">
            <circle cx="9" cy="9" r={RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth="2" />
            <circle cx="9" cy="9" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={CIRCUMFERENCE} strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)} />
          </svg>
        </UiButton>
      </PopoverTrigger>
      <PopoverContent side="top" className="small flex flex-col items-start gap-1.5 tabular-nums" {...popover.content}>
        <span data-context-summary>
          {compactTokens(context.used)} of {compactTokens(context.size)} tokens ({percent}%){approx}
        </span>
        <span className="caption text-muted-foreground">
          {exactTokens(context.used)} of {exactTokens(context.size)}
        </span>
        <Button size={phone ? 'touch' : 'sm'} disabled={running || compacting} onClick={compact}>
          <Minimize2 size={14} /> {compacting ? 'Compacting…' : 'Compact'}
        </Button>
        {threadUsage !== undefined && threadUsage.totalTurns > 0 && <ThreadTotals usage={threadUsage} onOpenUsage={openUsage} />}
      </PopoverContent>
    </Popover>
  );
}
