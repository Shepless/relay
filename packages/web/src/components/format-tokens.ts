import type { QuotaWindow } from '@relay-v3/contract';

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/** A count as a reader says it (`48.2k`, `1.2m`): the one compact token figure every chat and timeline line shares. */
export const compactTokens = (count: number): string => COMPACT.format(count).toLowerCase();

/** A prompt's size: fresh input plus cache reads and writes, the one total every Relay usage surface reports as "in". */
export const promptTokens = (counts: { readonly inputTokens: number; readonly cacheReadTokens: number; readonly cacheWriteTokens: number }): number =>
  counts.inputTokens + counts.cacheReadTokens + counts.cacheWriteTokens;

/** A whole count with thousands separators (`48,213`): what the hover breakdown shows beside the compact figure. */
export const exactTokens = (count: number): string => Math.round(count).toLocaleString('en-US');

/**
 * The share of a step's prompt served from cache, over the same denominator as every other Relay cache figure
 * (`input + cacheRead + cacheWrite`), or null when it cannot be said honestly: no prompt, or a step with partial
 * telemetry that saw no cache reads (its cached turns may simply not have reported). A partial step that did report
 * cache reads is a lower bound, so it is marked `approx`.
 */
export function cacheHitPercent(input: number, cacheRead: number, cacheWrite: number, partial: boolean): { readonly percent: number; readonly approx: boolean } | null {
  const total = input + cacheRead + cacheWrite;
  if (total === 0 || (partial && cacheRead === 0)) return null;
  return { percent: Math.round((cacheRead / total) * 100), approx: partial };
}

const UNIT_LABEL = { credits: 'AI credits', requests: 'requests' } as const;

function meteredAmount(unit: 'credits' | 'requests' | 'usd', value: number): string {
  if (unit === 'usd') return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return Math.round(value).toLocaleString('en-US');
}

/**
 * How a quota window reads, shared by Settings and `/usage`. `percent` is the bar to draw, or null for an uncapped
 * metered window (a bare counter: a 0 % bar would claim a limit that does not exist). `detail` is the provider's note.
 */
export function formatQuotaWindow(window: QuotaWindow, percent: number): { readonly text: string; readonly percent: number | null; readonly detail: string | null } {
  const detail = window.note ?? null;
  const unit = window.unit ?? 'percent';
  const rounded = Math.min(100, Math.round(percent));
  if (unit === 'percent' || window.usedValue == null) return { text: `${rounded}%`, percent: rounded, detail };
  const suffix = unit === 'usd' ? '' : ` ${UNIT_LABEL[unit]}`;
  if (window.unlimited === true || window.limitValue == null) return { text: `${meteredAmount(unit, window.usedValue)}${suffix} used`, percent: null, detail };
  return { text: `${meteredAmount(unit, window.usedValue)} / ${meteredAmount(unit, window.limitValue)}${suffix} · ${rounded}%`, percent: rounded, detail };
}
