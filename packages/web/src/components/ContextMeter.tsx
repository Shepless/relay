import type { RpcOutput } from '@relay-v3/contract';
import { useId } from 'react';
import { Button as UiButton } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger, useHoverPopover } from '../ui/popover';
import type { ModelSwitchItem, TurnMeta } from './chat-exchanges';
import { compactTokens, exactTokens, promptTokens } from './format-tokens';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';

/** How full a chat's context window is, as its runtime last reported it. */
export type ContextUse = NonNullable<RpcOutput<'chat.item'>['context']>;
/** A chat's cumulative usage across every model it has run on. */
export type ThreadUsage = NonNullable<RpcOutput<'chat.item'>['threadUsage']>;

const WARNING_PERCENT = 70;
const DESTRUCTIVE_PERCENT = 90;
const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

type MeterContext = ContextUse | string | null;

/** Starting a fresh chat from this one, offered beside Compact on the primary Lead chat. */
export interface MeterHandover {
  readonly onStart: () => void;
  readonly disabled: boolean;
  /** Why it cannot start now; null when it can. */
  readonly why: string | null;
  /** A handover being written holds Compact back too. */
  readonly compactDisabled: boolean;
}

/** A completed compaction invalidates every earlier count, including the snapshot from chat.item. */
export function latestContext(turns: ReadonlyMap<number, TurnMeta>, read: ContextUse | null, compact?: ModelSwitchItem): MeterContext {
  let latest: MeterContext = read;
  let latestTurn = -1;
  for (const meta of turns.values()) {
    if (meta.contextUsed === null || meta.turnId <= latestTurn) continue;
    latestTurn = meta.turnId;
    latest = measured(meta.contextUsed, meta.contextSize ?? read?.size, meta.telemetryQuality ?? 'partial');
  }
  if (compact?.turnId == null || compact.turnId < latestTurn) return latest;
  if (compact.turnId === latestTurn && !isPreCompactionCount(compact.handoff, turns, latestTurn)) return latest;
  return afterCompact(compact.handoff, turns.get(compact.turnId), latest);
}

/** A native `/compact` turn can still report the window it just emptied; a genuine drop (below this share of the old count) is kept. */
const STALE_SHARE = 0.9;

/** Whether the compact turn's own count is the pre-compaction window: near `beforeTokens`, or, when unknown, unchanged from the turn before. */
function isPreCompactionCount(handoff: ModelSwitchItem['handoff'], turns: ReadonlyMap<number, TurnMeta>, compactTurn: number): boolean {
  const used = turns.get(compactTurn)?.contextUsed;
  if (used == null || handoff?.strategy !== 'native_compact') return false;
  if (handoff.beforeTokens !== null) return used >= handoff.beforeTokens * STALE_SHARE;
  let priorTurn = -1;
  let prior: number | null = null;
  for (const meta of turns.values()) {
    if (meta.contextUsed === null || meta.turnId >= compactTurn || meta.turnId <= priorTurn) continue;
    priorTurn = meta.turnId;
    prior = meta.contextUsed;
  }
  return used === prior;
}

function afterCompact(handoff: ModelSwitchItem['handoff'], turn: TurnMeta | undefined, previous: MeterContext): MeterContext {
  if (handoff?.strategy !== 'fresh_handoff' || handoff.carriedTokens === null) return 'Compacted · updates on next reply';
  const size = turn?.contextSize ?? (typeof previous === 'string' ? undefined : previous?.size);
  return measured(handoff.carriedTokens, size, 'partial');
}

function measured(used: number, size: number | undefined, quality: ContextUse['quality']): MeterContext {
  if (!size) return `${exactTokens(used)} tokens${quality === 'partial' ? ' · approx.' : ''}`;
  return { used, size, quality };
}

type Level = 'neutral' | 'warning' | 'destructive';
const level = (percent: number): Level => (percent >= DESTRUCTIVE_PERCENT ? 'destructive' : percent >= WARNING_PERCENT ? 'warning' : 'neutral');
const TONE: Record<Level, string> = { neutral: 'text-muted-foreground', warning: 'text-warning', destructive: 'text-destructive' };

interface ContextMeterProps {
  readonly context: MeterContext;
  readonly activeCompact?: boolean;
  /** Lead is replying: Compact waits until it is done. */
  readonly running: boolean;
  readonly onCompact: () => Promise<unknown>;
  /** Totals across every model the thread ran on; shown in the popover once the thread has any turn. */
  readonly threadUsage?: ThreadUsage | undefined;
  /** Opens the usage summary; the action shows only with `threadUsage`. */
  readonly onOpenUsage?: () => void;
  /** With it the meter shows even before any token use is reported. */
  readonly handover?: MeterHandover | undefined;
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

const UNKNOWN = { percent: 0, label: 'Context use unknown', summary: <span data-context-summary>Token use not reported yet</span> };

/** What the meter shows; with a handover to offer, it shows even when no token use is known. */
const displayOf = (context: MeterContext, handover: MeterHandover | undefined) => meterDisplay(context) ?? (handover === undefined ? null : UNKNOWN);

function meterDisplay(context: MeterContext) {
  if (context === null) return null;
  if (typeof context === 'string') return { percent: 0, label: context, summary: <span data-context-summary>{context}</span> };
  if (context.size <= 0) return null;
  const percent = Math.min(100, Math.round((context.used / context.size) * 100));
  const approx = context.quality === 'partial' ? ' · approx.' : '';
  const summary = (
    <>
      <span data-context-summary>
        {compactTokens(context.used)} of {compactTokens(context.size)} tokens ({percent}%){approx}
      </span>
      <span className="caption text-muted-foreground">
        {exactTokens(context.used)} of {exactTokens(context.size)}
      </span>
    </>
  );
  return { percent, label: `Context ${percent}% used`, summary };
}

interface MeterActionsProps {
  readonly compacting: boolean;
  readonly running: boolean;
  readonly handover: MeterHandover | undefined;
  readonly onCompact: () => void;
  readonly onStart: () => void;
}

/** Compact, and beside it the fresh start where one is offered, with what tells them apart or holds them back. */
function MeterActions({ compacting, running, handover, onCompact, onStart }: MeterActionsProps) {
  const captionId = useId();
  const compactHeld = running || compacting || handover?.compactDisabled === true;
  /** A held button names the reason below it. */
  const reason = (held: boolean) => (held && handover !== undefined ? captionId : undefined);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className="touch-target" disabled={compactHeld} aria-describedby={reason(compactHeld)} onClick={onCompact}>
          <Icon name="minimize-2" size={14} /> {compacting ? 'Compacting…' : 'Compact'}
        </Button>
        {handover !== undefined && (
          <Button size="sm" className="touch-target" icon="square-plus" disabled={handover.disabled} aria-describedby={reason(handover.disabled)} onClick={onStart}>
            Start fresh with handover
          </Button>
        )}
      </div>
      {handover !== undefined && (
        <p id={captionId} className="caption max-w-[19rem] text-muted-foreground">
          {handover.why ?? 'Compact trims this chat in place. Start fresh archives it and opens a new chat with a full handover.'}
        </p>
      )}
    </>
  );
}

export function ContextMeter({ context, activeCompact = false, running, onCompact, threadUsage, onOpenUsage, handover }: ContextMeterProps) {
  const popover = useHoverPopover();
  const display = displayOf(context, handover);
  if (!display) return null;
  const { percent, label, summary } = display;
  const shown = level(percent);
  // the usage summary takes over: a pinned popover would otherwise stay open over it
  const openUsage = onOpenUsage === undefined ? undefined : () => {
    popover.root.onOpenChange(false);
    onOpenUsage();
  };
  // closed so the feed, where the compaction shows, is in view
  const compact = () => {
    popover.root.onOpenChange(false);
    void onCompact();
  };
  const startFresh = () => {
    popover.root.onOpenChange(false);
    handover?.onStart();
  };
  return (
    <Popover {...popover.root}>
      <PopoverTrigger asChild {...popover.trigger}>
        <UiButton
          variant="ghost"
          size="icon-md"
          className={TONE[shown]}
          aria-label={label}
          data-context-meter={shown}
        >
          <svg viewBox="0 0 18 18" className="size-[18px] -rotate-90" aria-hidden="true">
            <circle cx="9" cy="9" r={RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth="2" />
            <circle cx="9" cy="9" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={CIRCUMFERENCE} strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)} />
          </svg>
        </UiButton>
      </PopoverTrigger>
      <PopoverContent side="top" className="small flex flex-col items-start gap-1.5 tabular-nums" {...popover.content}>
        {summary}
        <MeterActions compacting={activeCompact} running={running} handover={handover} onCompact={compact} onStart={startFresh} />
        {threadUsage !== undefined && threadUsage.totalTurns > 0 && <ThreadTotals usage={threadUsage} onOpenUsage={openUsage} />}
      </PopoverContent>
    </Popover>
  );
}
