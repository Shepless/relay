import { Popover, PopoverContent, PopoverTrigger, useHoverPopover } from '../ui/popover';
import type { TurnMeta } from './chat-exchanges';
import { compactTokens, exactTokens } from './format-tokens';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { formatEffortName, formatModelName } from './relay/StepRunner';

/** A wait shorter than this is not worth saying. */
const SHOWN_WAIT_MS = 500;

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

const modelLabel = (meta: TurnMeta): string => {
  const model = formatModelName(meta.model || meta.runner || 'Unknown model');
  return meta.effort ? `${model} · ${formatEffortName(meta.effort)}` : model;
};

/**
 * A quiet line under a finished Lead reply: the provider, model and effort that turn actually ran on (from its own
 * `turnMeta`, never the picker), how long it took, its tokens and cache read share, and "approx." when the runtime
 * reported only part of it. Hovering shows every exact number; a tap pins them open until tapped again, Escape or a
 * tap elsewhere. Nothing shows for a turn still running or one with no `turnMeta` yet.
 */
export function ReplyFooter({ meta }: { readonly meta: TurnMeta | undefined }) {
  const popover = useHoverPopover();
  if (meta === undefined || !finished(meta)) return null;
  const approx = meta.telemetryQuality === 'partial';
  const cache = cacheReadPercent(meta);
  const parts = [
    modelLabel(meta),
    duration(meta.activeMs) + (meta.waitMs >= SHOWN_WAIT_MS ? ` + ${duration(meta.waitMs)} wait` : ''),
    `${compactTokens(meta.inputTokens)} in / ${compactTokens(meta.outputTokens)} out`,
    cache === null ? null : `${cache}% cache`,
    approx ? 'approx.' : null,
  ].filter((part): part is string => part !== null);
  return (
    <Popover {...popover.root}>
      <PopoverTrigger asChild {...popover.trigger}>
        <button
          type="button"
          data-reply-footer
          aria-label="Reply details"
          className="caption flex w-fit max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-sm text-left text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
        >
          {meta.runner !== null && <BrandIcon name={brandOfProvider(meta.runner)} size={14} />}
          {parts.map((part, index) => (
            <span key={part} className="whitespace-nowrap">
              {index > 0 && <span aria-hidden="true">· </span>}
              {part}
            </span>
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" {...popover.content}>
        <Breakdown meta={meta} />
      </PopoverContent>
    </Popover>
  );
}

/** Every number of the turn, exact. */
function Breakdown({ meta }: { readonly meta: TurnMeta }) {
  const model = [meta.runner, meta.model ? formatModelName(meta.model) : null, meta.effort ? formatEffortName(meta.effort) : null]
    .filter(Boolean)
    .join(' · ') || 'Unknown';
  const rows: (readonly [string, string])[] = [
    ['Model', model],
    ['Active', duration(meta.activeMs)],
    ['Waiting', duration(meta.waitMs)],
    ['Input tokens', exactTokens(meta.inputTokens)],
    ['Output tokens', exactTokens(meta.outputTokens)],
    ['Cache read', exactTokens(meta.cacheReadTokens)],
    ['Cache write', exactTokens(meta.cacheWriteTokens)],
    ['Thinking tokens', exactTokens(meta.thoughtTokens)],
  ];
  if (meta.contextUsed !== null && meta.contextSize !== null) rows.push(['Context', `${exactTokens(meta.contextUsed)} of ${exactTokens(meta.contextSize)}`]);
  if (meta.telemetryQuality === 'partial') rows.push(['Telemetry', 'partial (approx.)']);
  return (
    <dl data-reply-breakdown className="small grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-right tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
