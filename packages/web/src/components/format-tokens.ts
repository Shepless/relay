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
