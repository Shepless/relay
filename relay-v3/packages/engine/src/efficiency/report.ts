// `efficiency.report`: the one efficiency report the Lead's `efficiency_report` tool and the Efficiency screen both
// read. Step rankings and check stats from storage, and the advisor's suggestions over the rankings, step times, check stats and runner aborts, all
// over one window; no model call, so the same history always gives the same report.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { EfficiencyStore, type SqlConnection } from '@relay-v3/storage';
import { adviseEfficiency } from './advisor';
import { stepTimes } from './rollups';

type ReportInput = RpcInput<'efficiency.report'>;
type Report = RpcOutput<'efficiency.report'>;

/** How far back the report looks when no `since` is given. */
const DEFAULT_WINDOW_MS = 30 * 86_400_000;

/** The report over `[since, until)` (by default the last 30 days), with suggestions unless `includeSuggestions` is false. */
export function efficiencyReport(conn: SqlConnection, now: () => number, input: ReportInput): Report {
  const { includeSuggestions, ...filter } = input;
  const until = filter.until ?? now() + 1;
  const since = filter.since ?? Math.max(0, until - DEFAULT_WINDOW_MS);
  const store = new EfficiencyStore(conn, now);
  const window = { ...filter, since, until };
  const rows = store.stepRankings(window);
  const checkStats = store.checkStats({ since, until });
  if (includeSuggestions === false) return { since, until, rows, checkStats };
  const runnerAborts = store.runnerAbortStats({ since, until });
  return { since, until, rows, checkStats, suggestions: adviseEfficiency(rows, stepTimes(conn, window), { checkStats, runnerAborts }) };
}
