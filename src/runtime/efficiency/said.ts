import { fromSaid, trendOf, type MeasureKey, type Measures } from '../../shared/efficiency';
import { FINDING_KINDS } from '../../shared/findingKinds';
import type { Efficiency, EfficiencyRow } from './Efficiency';

const NONE = 'no records';
const num = (n: number): string => n.toLocaleString('en-US');
const mins = (n: number): string => `${Math.round(n * 10) / 10} min`;
const tokensLine = (t: { input: number; cached: number; written: number; output: number }, recorded = true): string =>
  recorded ? `input ${num(t.input)}, cached ${num(t.cached)}, written to cache ${num(t.written)}, output ${num(t.output)}` : NONE;

/**
 * A milestone row's measures: each null (never 0) when the row has nothing to divide. A row holds only totals and
 * `slicesMerged`, so every measure is over the merged slices: one merged without a log or a token record counts as
 * 0 in it, where `measuresOf` (shared/efficiency.ts) would leave it out. Exact per-slice measures need
 * `Efficiency.milestones()` to expose them; that is a follow-up slice.
 */
function measuresOfRow(row: EfficiencyRow): Measures {
  const total = row.tokens.input + row.tokens.cached + row.tokens.written + row.tokens.output;
  return {
    tokensPerSlice: total > 0 && row.slicesMerged ? total / row.slicesMerged : null,
    firstTryRate: row.slicesMerged ? row.firstTryMerged / row.slicesMerged : null,
    minutesPerSlice: row.minutesTotal > 0 && row.slicesMerged ? row.minutesTotal / row.slicesMerged : null,
  };
}

/** Findings counted by kind, "not sorted" last. */
function findingsSaid(findings: readonly { kind: string | null }[]): string[] {
  const count = (kind: string | null) => findings.filter((f) => f.kind === kind).length;
  const parts = [...FINDING_KINDS, null].filter((kind) => count(kind)).map((kind) => `${kind ?? 'not sorted'} ${count(kind)}`);
  return [`Findings: ${parts.join(', ') || 'none'}`];
}

const LABELS: Record<MeasureKey, string> = { tokensPerSlice: 'Tokens per slice', firstTryRate: 'Merged first try', minutesPerSlice: 'Minutes per slice' };

/** One milestone's lines: each measure with the nearest earlier value and better or worse. */
function rowSaid(rows: readonly EfficiencyRow[], index: number): string {
  const list = rows.map((row) => ({ milestone: row.milestoneId, measures: measuresOfRow(row) }));
  const lines = (Object.keys(LABELS) as MeasureKey[]).map((key) => {
    const value = list[index].measures[key];
    const trend = trendOf(list, index, key);
    const shown = value === null ? NONE : key === 'firstTryRate' ? `${Math.round(value * 100)}%` : key === 'tokensPerSlice' ? num(Math.round(value)) : mins(value);
    return `  ${LABELS[key]}: ${shown}${value === null ? '' : ` (${fromSaid(key, trend)}${trend.verdict === 'better' || trend.verdict === 'worse' ? `, ${trend.verdict}` : ''})`}`;
  });
  const row = rows[index];
  return [`${row.milestoneId}: ${row.name} (${row.slicesMerged} slice${row.slicesMerged === 1 ? '' : 's'} merged)`, ...lines].join('\n');
}

/**
 * What the Lead's `efficiency_report` says: the trend list, one milestone's report (`milestone`) or one slice's usage
 * (`slice`, by its plan's path; `slices` are the paths there are). Built from the one query the Efficiency page reads.
 */
export function efficiencySaid(efficiency: Efficiency, input: { milestone?: string; slice?: string }, slices: readonly string[]): { problem: string | null; said?: string } {
  const rows = efficiency.milestones();
  if (input.slice) {
    const usage = efficiency.slice(input.slice);
    if (!usage) {
      return { problem: `${input.slice} is not a slice with a record. Slices: ${slices.join(', ') || 'none'}` };
    }
    const recorded = usage.tokensRecorded;
    const steps = usage.stepMinutes;
    return {
      problem: null,
      said: [
        `Slice ${input.slice}: ${mins(usage.minutes)} (${mins(usage.heldMinutes)} held), ${usage.retries} retr${usage.retries === 1 ? 'y' : 'ies'}`,
        `Tokens: ${recorded ? num(usage.tokens.input + usage.tokens.cached + usage.tokens.written + usage.tokens.output) : NONE}${recorded ? ` (${tokensLine(usage.tokens)})` : ''}`,
        `Step minutes: build ${mins(steps.build)}, test ${mins(steps.test)}, review ${mins(steps.review)}, merge ${mins(steps.merge)}`,
        ...usage.tries.map((t) => `Try ${t.n}: ${num(t.tokens)} tokens, ${mins(t.minutes)}, ${t.outcome ?? 'not finished'}`),
        ...findingsSaid(usage.findings),
      ].join('\n'),
    };
  }
  if (input.milestone) {
    const report = efficiency.report(input.milestone);
    if (!report) {
      return { problem: `there is no milestone "${input.milestone}" with a record. Milestones: ${rows.map((row) => row.milestoneId).join(', ') || 'none'}` };
    }
    const steps = report.stepMinutes;
    const index = rows.findIndex((row) => row.milestoneId === input.milestone);
    return {
      problem: null,
      said: [
        index >= 0 ? rowSaid(rows, index) : `${input.milestone}: nothing merged yet`,
        `Tokens: ${tokensLine(report.tokens, report.slices.some((slice) => slice.tokensRecorded))}`,
        `Step minutes: build ${mins(steps.build)}, test ${mins(steps.test)}, review ${mins(steps.review)}, merge ${mins(steps.merge)}`,
        `Slices (${report.slices.length}):`,
        ...report.slices.map((slice) => `- ${slice.sliceId} ${slice.title}: ${slice.tokensRecorded ? `${num(slice.tokensTotal)} tokens` : `tokens ${NONE}`}, ${mins(slice.minutes)}, ${slice.retries} retr${slice.retries === 1 ? 'y' : 'ies'}`),
      ].join('\n'),
    };
  }
  return { problem: null, said: rows.length ? rows.map((_, i) => rowSaid(rows, i)).join('\n') : 'No milestone has a merged slice yet.' };
}
