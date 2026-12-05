/** What a milestone's usage comes to, and whether it did better than the one before: one rule for the page and the Lead's tool. */
export const MEASURES = ['tokensPerSlice', 'firstTryRate', 'minutesPerSlice'] as const;
export type MeasureKey = (typeof MEASURES)[number];
export type Measures = Record<MeasureKey, number | null>;

/** A merged slice: `tokens` is null without token records, `retries` and `minutes` null without a log. */
export interface SliceMeasure {
  tokens: number | null;
  retries: number | null;
  minutes: number | null;
}

const mean = (values: number[]): number | null => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

/** Each measure over its own denominator; null, never 0, when it has none. */
export function measuresOf(slices: readonly SliceMeasure[]): Measures {
  const tokens = slices.flatMap((slice) => (slice.tokens === null ? [] : [slice.tokens]));
  const retries = slices.flatMap((slice) => (slice.retries === null ? [] : [slice.retries]));
  const minutes = slices.flatMap((slice) => (slice.minutes === null ? [] : [slice.minutes]));
  return {
    tokensPerSlice: mean(tokens),
    firstTryRate: retries.length ? retries.filter((n) => n === 0).length / retries.length : null,
    minutesPerSlice: mean(minutes),
  };
}

export type Verdict = 'better' | 'worse' | 'same' | 'none';
export interface Trend {
  verdict: Verdict;
  /** The nearest earlier milestone that has a value for this measure. */
  from: { milestone: string; value: number } | null;
  arrow: '↑' | '↓' | '—';
}

const HIGHER_IS_BETTER: Record<MeasureKey, boolean> = { tokensPerSlice: false, firstTryRate: true, minutesPerSlice: false };

/** Milestones oldest first; the trend of `rows[index]` for one measure against the nearest earlier one with a value. */
export function trendOf(rows: readonly { milestone: string; measures: Measures }[], index: number, key: MeasureKey): Trend {
  const value = rows[index]?.measures[key] ?? null;
  let from: Trend['from'] = null;
  for (let i = index - 1; i >= 0 && from === null; i--) {
    const before = rows[i].measures[key];
    if (before !== null) {
      from = { milestone: rows[i].milestone, value: before };
    }
  }
  if (value === null || from === null) {
    return { verdict: 'none', from, arrow: '—' };
  }
  if (value === from.value) {
    return { verdict: 'same', from, arrow: '—' };
  }
  const up = value > from.value;
  return { verdict: up === HIGHER_IS_BETTER[key] ? 'better' : 'worse', from, arrow: up ? '↑' : '↓' };
}

const valueSaid = (key: MeasureKey, value: number): string => (key === 'firstTryRate' ? `${Math.round(value * 100)}%` : Math.round(value).toLocaleString('en-US'));

/** "↑ from 78% in M11", or "— nothing before it". */
export function fromSaid(key: MeasureKey, trend: Trend): string {
  return trend.from === null ? '— nothing before it' : `${trend.arrow === '—' ? '=' : trend.arrow} from ${valueSaid(key, trend.from.value)} in ${trend.from.milestone}`;
}
