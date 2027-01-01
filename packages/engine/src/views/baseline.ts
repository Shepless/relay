import type { SqlConnection } from '@relay-v3/storage';

// Rechecking a commit advances accepted_order even when its row ID and timestamp stay the same.
const LATEST = `SELECT commit_id AS commitId, outcome, created_at AS at FROM baselines
  WHERE accepted_order > 0 ORDER BY accepted_order DESC LIMIT 1`;

const LATEST_DETAIL = `SELECT b.commit_id AS commitId, b.outcome, b.created_at AS at,
    c.cwd, c.command, c.output_hash AS outputHash
  FROM baselines AS b LEFT JOIN check_runs AS c ON c.id = b.check_run_id
  WHERE b.accepted_order > 0 ORDER BY b.accepted_order DESC LIMIT 1`;

export function latestBaseline(conn: Pick<SqlConnection, 'prepare'>) {
  return conn.prepare(LATEST).get() as { commitId: string; outcome: string; at: number } | undefined;
}

export function latestBaselineDetail(conn: Pick<SqlConnection, 'prepare'>) {
  return conn.prepare(LATEST_DETAIL).get() as
    | { commitId: string; outcome: string; at: number; cwd: string | null; command: string | null; outputHash: string | null }
    | undefined;
}
