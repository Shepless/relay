import type { SqlConnection } from '@relay-v3/storage';

// Rechecking a commit advances accepted_order even when its row ID and timestamp stay the same.
const LATEST = `SELECT commit_id AS commitId, outcome, created_at AS at FROM baselines
  WHERE accepted_order > 0 ORDER BY accepted_order DESC LIMIT 1`;

export function latestBaseline(conn: Pick<SqlConnection, 'prepare'>) {
  return conn.prepare(LATEST).get() as { commitId: string; outcome: string; at: number } | undefined;
}
