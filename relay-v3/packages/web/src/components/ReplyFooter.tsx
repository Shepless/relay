import { useRef, useState } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import type { TurnMeta } from './chat-exchanges';
import { ProviderLogo } from './ProviderLogo';

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const EXACT = new Intl.NumberFormat('en');
/** A wait shorter than this is not worth saying. */
const SHOWN_WAIT_MS = 500;

const compact = (count: number): string => COMPACT.format(count).toLowerCase();

/** A duration as a reader says it: `0.4s`, `12s`, `2m 05s`. */
function duration(ms: number): string {
  const seconds = ms / 1000;
  // rounded before each boundary, so 9.97 s reads `10s` and 59.6 s reads `1m 00s`, never `10.0s` or `60s`
  if (seconds < 9.95) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s`;
}

/**
 * The share of the prompt read from cache, as a whole percent: null when nothing was sent, or when partial telemetry
 * reported no cache use at all (it may simply not report it, so 0% would be a guess).
 */
function cacheReadPercent(meta: TurnMeta): number | null {
  const sent = meta.inputTokens + meta.cacheReadTokens + meta.cacheWriteTokens;
  if (sent === 0) return null;
  if (meta.telemetryQuality === 'partial' && meta.cacheReadTokens === 0 && meta.cacheWriteTokens === 0) return null;
  return Math.round((meta.cacheReadTokens / sent) * 100);
}

const finished = (meta: TurnMeta): boolean => meta.state === 'done' || meta.state === 'failed' || meta.state === 'stopped';

/**
 * A quiet line under a finished Lead reply: the provider, model and effort that turn actually ran on (from its own
 * `turnMeta`, never the picker), how long it took, its tokens and cache read share, and "approx." when the runtime
 * reported only part of it. Hovering shows every exact number; a tap pins them open until tapped again, Escape or a
 * tap elsewhere. Nothing shows for a turn still running or one with no `turnMeta` yet.
 */
export function ReplyFooter({ meta }: { readonly meta: TurnMeta | undefined }) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (meta === undefined || !finished(meta)) return null;
  const approx = meta.telemetryQuality === 'partial';
  const cache = cacheReadPercent(meta);
  const parts = [
    [meta.model || meta.runner || 'Unknown model', meta.effort].filter(Boolean).join(' · '),
    duration(meta.activeMs) + (meta.waitMs >= SHOWN_WAIT_MS ? ` + ${duration(meta.waitMs)} wait` : ''),
    `${compact(meta.inputTokens)} in / ${compact(meta.outputTokens)} out`,
    cache === null ? null : `${cache}% cache`,
    approx ? 'approx.' : null,
  ].filter((part): part is string => part !== null);
  return (
    <Tooltip open={hovered || pinned} onOpenChange={setHovered}>
      <TooltipTrigger asChild>
        <button
          ref={trigger}
          type="button"
          data-reply-footer
          aria-label="Reply details"
          aria-expanded={pinned}
          onClick={() => setPinned(!pinned)}
          className="flex w-fit max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded text-left text-[11px] text-muted-foreground hover:text-foreground"
        >
          {meta.runner !== null && <ProviderLogo provider={meta.runner} className="size-3" />}
          {parts.map((part, index) => (
            <span key={part} className="whitespace-nowrap">
              {index > 0 && <span aria-hidden="true">· </span>}
              {part}
            </span>
          ))}
        </button>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        align="start"
        onEscapeKeyDown={() => setPinned(false)}
        onPointerDownOutside={(event) => !trigger.current?.contains(event.target as Node) && setPinned(false)}
      >
        <Breakdown meta={meta} />
      </TooltipContent>
    </Tooltip>
  );
}

/** Every number of the turn, exact. */
function Breakdown({ meta }: { readonly meta: TurnMeta }) {
  const rows: (readonly [string, string])[] = [
    ['Model', [meta.runner, meta.model, meta.effort].filter(Boolean).join(' · ') || 'Unknown'],
    ['Active', duration(meta.activeMs)],
    ['Waiting', duration(meta.waitMs)],
    ['Input tokens', EXACT.format(meta.inputTokens)],
    ['Output tokens', EXACT.format(meta.outputTokens)],
    ['Cache read', EXACT.format(meta.cacheReadTokens)],
    ['Cache write', EXACT.format(meta.cacheWriteTokens)],
    ['Thinking tokens', EXACT.format(meta.thoughtTokens)],
  ];
  if (meta.contextUsed !== null && meta.contextSize !== null) rows.push(['Context', `${EXACT.format(meta.contextUsed)} of ${EXACT.format(meta.contextSize)}`]);
  if (meta.telemetryQuality === 'partial') rows.push(['Telemetry', 'partial (approx.)']);
  return (
    <dl data-reply-breakdown className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="opacity-80">{label}</dt>
          <dd className="text-right tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
