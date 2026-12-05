import type { MilestoneReport } from '../../../src/shared/contracts/efficiency';
import type { Trace } from '../../../src/shared/contracts/trace';
import type { Bridge } from '../bridge';
import { useReport } from '../efficiency/useReport';
import { usageTotal } from '../efficiency/useSliceUsage';

/** What a milestone has cost so far: each null, never 0, when nothing of it has records. */
export interface Totals {
  /** Tokens on its slices: the Efficiency report's own total for the milestone. */
  slices: number | null;
  /** Tokens on its questions: the trace's `investigationTokens`. */
  questions: number | null;
}

/** The slices' tokens from a milestone's report: its total, or null when there is none or no slice of it recorded any. */
export const sliceTokens = (report: MilestoneReport | null | undefined): number | null =>
  Array.isArray(report?.slices) && report.slices.some((slice) => slice.tokensRecorded) ? usageTotal(report) : null;

/**
 * A milestone's totals from the two views that already hold them (`efficiency:report:<milestone>` and the trace): the
 * Roadmap works out no cost of its own. Without a bridge nothing is read and both are null.
 */
export function useTotals(bridge: Bridge | undefined, milestoneId: string | undefined, trace: Trace | undefined): Totals {
  const report = useReport(bridge && milestoneId ? bridge : undefined, milestoneId);
  return { slices: sliceTokens(report), questions: trace?.investigationTokens ?? null };
}
