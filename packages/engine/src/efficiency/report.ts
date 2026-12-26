// `efficiency.report`: the one efficiency report the Lead's `efficiency_report` tool and the Efficiency screen both
// read. Step rankings, check stats by phase and the spend, time, failure, verdict, model cache and release rollups
// from storage, and the advisor's suggestions over the rankings, step times, check stats and runner aborts, all over
// one window; no model call, so the same history always gives the same report.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import {
  EfficiencyStore, readFailureVerdictStats, readModelCacheStats, readReleaseRollups, readSpendBreakdown, readTimeSplit,
  type BlobStore, type SqlConnection,
} from '@relay-v3/storage';
import { adviseEfficiency } from './advisor';
import { readCheckHealth } from './check-health';
import { stepTimes } from './rollups';

type ReportInput = RpcInput<'efficiency.report'>;
type Report = RpcOutput<'efficiency.report'>;

/** How far back the report looks when no `since` is given. */
const DEFAULT_WINDOW_MS = 30 * 86_400_000;

/**
 * The report over `[since, until)` (by default the last 30 days), with suggestions unless `includeSuggestions` is
 * false. The workflow, step and slice-kind filters narrow the rankings and suggestions; the rollups cover the whole
 * window, and the releases are the newest `releaseLimit` (20 by default) whatever the window.
 */
export function efficiencyReport(conn: SqlConnection, now: () => number, input: ReportInput, blobs?: Pick<BlobStore, 'read'>): Report {
  const { includeSuggestions, releaseLimit, ...filter } = input;
  const until = filter.until ?? now() + 1;
  const since = filter.since ?? Math.max(0, until - DEFAULT_WINDOW_MS);
  const store = new EfficiencyStore(conn, now);
  const window = { ...filter, since, until };
  const span = { since, until };
  const rows = store.stepRankings(window);
  const checkStats = store.checkStats(span);
  const overview = {
    since, until, rows, checkStats,
    checkHealth: readCheckHealth(conn, blobs, now()),
    releases: readReleaseRollups(conn, releaseLimit),
    spend: readSpendBreakdown(conn, span),
    timeSplit: readTimeSplit(conn, span, now()),
    ...readFailureVerdictStats(conn, span),
    cacheByModel: readModelCacheStats(conn, span),
  };
  if (includeSuggestions === false) return overview;
  const runnerAborts = store.runnerAbortStats(span);
  return { ...overview, suggestions: adviseEfficiency(rows, stepTimes(conn, window), { checkStats, runnerAborts }) };
}
