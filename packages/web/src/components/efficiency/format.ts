import { FAILURE_KINDS, REVIEW_VERDICTS, type CostSource, type ReviewVerdict, type StepFailureKind } from '@relay-v3/contract';

/** Shown where a figure is unknown, so a missing number is never mistaken for zero. */
export const DASH = '—';

/** Dollars to the cent, or to the tenth of a cent under $1, where cheap dispatches would otherwise all read `$0.00`. */
export const dollars = (usd: number): string => `$${usd < 1 ? usd.toFixed(3) : usd.toFixed(2)}`;

/** Milliseconds as the shortest readable span: `850 ms`, `12.3 s`, `4.5 min`. */
export function span(ms: number | null): string {
  if (ms === null) return DASH;
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** A 0..1 rate as a whole percent. */
export const percent = (rate: number | null): string => (rate === null ? DASH : `${Math.round(rate * 100)}%`);

/** A token count as `950`, `1.2k` or `3.4M`. */
export function compactTokens(count: number): string {
  if (count < 1_000) return `${Math.round(count)}`;
  if (count < 999_950) return `${(count / 1_000).toFixed(1)}k`; // 999 950 and up would round to "1000.0k"
  return `${(count / 1_000_000).toFixed(1)}M`;
}

const COST_SOURCE: Readonly<Record<CostSource, string>> = { reported: 'Reported', estimated: 'Estimated', mixed: 'Mixed', unknown: 'Unknown' };
export const costSourceLabel = (source: CostSource): string => COST_SOURCE[source];

/** A route as one token: `runner/model`, then `@effort` and `:speed` when set. */
export const routeOf = (route: { readonly runner: string; readonly model: string; readonly effort: string | null; readonly speed: string | null }): string =>
  `${route.runner}/${route.model}${route.effort === null ? '' : `@${route.effort}`}${route.speed === null ? '' : `:${route.speed}`}`;

const FAILURE_KIND: Readonly<Record<StepFailureKind, string>> = {
  tests_failed: 'Tests failed',
  did_not_run: 'Did not run',
  timed_out: 'Timed out',
  merge_conflict: 'Merge conflict',
  empty_build: 'Empty build',
  scope_violation: 'Out of scope',
  no_verdict: 'No verdict',
  runner_error: 'Runner error',
};
export const failureKindLabel = (kind: StepFailureKind): string => FAILURE_KIND[kind];
/** A retired `failure_kind` still sits in old rows, so it reads as its stored name instead of being dropped. */
export const isCurrentFailureKind = (kind: string): kind is StepFailureKind => (FAILURE_KINDS as readonly string[]).includes(kind);
export const failureLabel = (kind: string): string => (isCurrentFailureKind(kind) ? failureKindLabel(kind) : kind);

const VERDICT: Readonly<Record<ReviewVerdict, string>> = { approve: 'Approve', approve_with_fixes: 'Approve with fixes', changes_needed: 'Changes needed', needs_decision: 'Needs decision' };
export const verdictLabel = (verdict: ReviewVerdict): string => VERDICT[verdict];
/** A verdict as stored on a step, which may be one the review no longer gives. */
const isReviewVerdict = (verdict: string): verdict is ReviewVerdict => (REVIEW_VERDICTS as readonly string[]).includes(verdict);
export const storedVerdictLabel = (verdict: string): string => (isReviewVerdict(verdict) ? verdictLabel(verdict) : verdict);

/** The two stretches of a check run's time: waiting for a test lease, then running. */
const CHECK_PHASE = { lease_wait: 'Waiting for lease', run: 'Running' } as const;
export const checkPhaseLabel = (phase: keyof typeof CHECK_PHASE): string => CHECK_PHASE[phase];

/** When in a slice's delivery a check ran: the first run, the re-run after a merge rebase, or the baseline taken before the work. */
const CHECK_RUN_PHASE = { initial: 'Initial', merge_retest: 'Merge retest', baseline: 'Baseline' } as const;
export const checkRunPhaseLabel = (phase: keyof typeof CHECK_RUN_PHASE): string => CHECK_RUN_PHASE[phase];
