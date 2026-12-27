import type { CostSource } from '@relay-v3/contract';

/** Shown where a figure is unknown, so a missing number is never mistaken for zero. */
export const DASH = '—';

/** Dollars to the cent, or to the tenth of a cent under $1, where cheap dispatches would otherwise all read `$0.00`. */
export const dollars = (usd: number): string => `$${usd < 1 ? usd.toFixed(3) : usd.toFixed(2)}`;

/** What a dollar figure is: the tokens at public list prices, not what was paid. */
export const API_VALUE_LABEL = 'Est. API value';
/** Shown for a figure with no price behind it (an unpriced model, an uncosted v2 release), never as `$0.00`. */
export const NO_PRICE = 'No price';
/** `usd`, or `No price` when it is missing or its source is unknown. */
export const costText = (usd: number | null, source: CostSource): string => (usd === null || source === 'unknown' ? NO_PRICE : dollars(usd));

/** Milliseconds as the shortest readable span: `850 ms`, `12.3 s`, `4.5 min`. */
export function span(ms: number | null): string {
  if (ms === null) return DASH;
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** Milliseconds in compact editorial clock form: `45s`, `3m 40s`, `38m`, `2h 14m`. */
export function clockSpan(ms: number | null): string {
  if (ms === null) return DASH;
  const totalSec = Math.max(0, Math.round(ms / 1_000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 10 && sec > 0) return `${totalMin}m ${sec}s`;
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
}

/** Hours formatted cleanly for headline figures (`9.4h`, `38m`, `45s`). */
export function compactHours(ms: number | null): string {
  if (ms === null) return DASH;
  if (ms < 3_600_000) return clockSpan(ms);
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

/** A 0..1 rate as a whole percent. */
export const percent = (rate: number | null): string => (rate === null ? DASH : `${Math.round(rate * 100)}%`);

/** A route as one key: `runner/model`, then `@effort` and `:speed` when set. Never shown; `routeLabel` words it. */
export const routeOf = (route: { readonly runner: string; readonly model: string; readonly effort: string | null; readonly speed: string | null }): string =>
  `${route.runner}/${route.model}${route.effort === null ? '' : `@${route.effort}`}${route.speed === null ? '' : `:${route.speed}`}`;
