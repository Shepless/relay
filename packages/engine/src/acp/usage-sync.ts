// What the engine tells the host's token ledger (`global.db`): the oldest turn still running (the ledger's watermark
// may never pass it), the role a session's turns count under, and the backfill of terminal turns the ledger missed
// (a crash, an upgrade). Live turns and the backfill classify with the one SQL expression below.
import type { EngineToServer } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

/** One day's counters for a (subscription, runner, model, role), as `usage.turn` and `usage.backfill` carry them. */
export type UsageBucket = Extract<EngineToServer, { type: 'usage.turn' }>['bucket'];

const DAY_MS = 86_400_000;
const BACKFILL_DAYS = 90;
const CHUNK = 500;

/**
 * A session's role, over its row `s` and the run `r` of its dispatch: a chat is Lead's when it is the primary Lead chat
 * or its agent is named Lead; a dispatch is delivery when its run builds a slice, a playbook when it is a thinking run.
 */
export const usageRoleSql = `CASE
  WHEN s.dispatch_id IS NULL THEN CASE WHEN s.is_primary_lead = 1 OR lower(s.agent_name) = 'lead' THEN 'lead' ELSE 'other' END
  WHEN r.workflow_kind = 'delivery' OR r.slice_id IS NOT NULL THEN 'delivery'
  WHEN r.workflow_kind = 'thinking' THEN 'playbook'
  ELSE 'other' END`;

/** Joins a session `s` to the run `r` its dispatch belongs to, for `usageRoleSql`. */
export const USAGE_ROLE_JOINS = `LEFT JOIN step_dispatches AS d ON d.id = s.dispatch_id LEFT JOIN runs AS r ON r.id = d.run_id`;

/** Named explicitly: unforced, SQLite walks `turns` by rowid from the oldest finished turn instead of the few active ones. */
export const MIN_ACTIVE_TURN_SQL = `SELECT min(id) AS id FROM turns INDEXED BY turns_active WHERE state = 'running'`;

/** The oldest turn still running, through the partial index `turns_active`; null when none. */
export function minActiveTurnId(conn: SqlConnection): number | null {
  const row = conn.prepare(MIN_ACTIVE_TURN_SQL).get() as { id: number | null };
  return row.id === null ? null : Number(row.id);
}

const NEWEST_TERMINAL = `SELECT max(id) AS id FROM turns WHERE id > ? AND id <= ? AND state IN ('done', 'failed', 'stopped') AND ended_at IS NOT NULL`;

/** Terminal turns of the last 90 days past the watermark and not yet counted, summed per day, subscription, model and role. */
const BUCKETS = `SELECT strftime('%Y-%m-%d', t.ended_at / 1000, 'unixepoch') AS dayUtc, coalesce(t.runner_kind, s.runner_kind) AS subscriptionId,
    coalesce(t.model_id, s.model_id, 'unknown') AS model, ${usageRoleSql} AS role, count(*) AS turns,
    sum(t.input_tokens) AS inputTokens, sum(t.cache_read_tokens) AS cacheReadTokens, sum(t.cache_write_tokens) AS cacheWriteTokens,
    sum(CASE WHEN t.telemetry_quality = 'full' OR t.cache_read_tokens > 0 THEN t.input_tokens + t.cache_read_tokens + t.cache_write_tokens ELSE 0 END) AS cacheDenomTokens,
    sum(t.output_tokens) AS outputTokens, sum(t.cost_usd) AS costUsd, sum(t.telemetry_quality IS NOT 'full') AS partialTurns
  FROM turns AS t JOIN sessions AS s ON s.id = t.session_id ${USAGE_ROLE_JOINS}
  WHERE t.id > ? AND t.id <= ? AND t.state IN ('done', 'failed', 'stopped') AND t.ended_at >= ?
    AND t.id NOT IN (SELECT value FROM json_each(?))
  GROUP BY 1, 2, 3, 4`; // by position: a name here would bind to a column of the joined tables first

/** What the host's ledger already counts for this project (`lifecycle.wake`'s `usageWatermark`). */
export interface UsageWatermark {
  readonly lastTurnId: number;
  readonly alreadyCountedTurnIds: readonly number[];
}

/**
 * Sends the host the terminal turns its ledger missed, as `usage.backfill` chunks of at most 500 buckets, the last one
 * `final`. Only turns older than the oldest running one are taken (a running turn reports itself live and the watermark
 * may not pass it); the watermark still moves up to the newest of them when none is recent enough to count, so old
 * turns are never scanned twice. `providerOf` names the provider of a subscription (its bucket's `runner`).
 */
export function backfillTurnUsage(
  conn: SqlConnection, watermark: UsageWatermark, now: number, send: (message: EngineToServer) => void, providerOf: (subscriptionId: string) => string,
): void {
  const active = minActiveTurnId(conn);
  const ceiling = active === null ? Number.MAX_SAFE_INTEGER : active - 1;
  const newest = (conn.prepare(NEWEST_TERMINAL).get(watermark.lastTurnId, ceiling) as { id: number | null }).id;
  if (newest === null) return;
  const upToTurnId = Number(newest);
  const rows = conn.prepare(BUCKETS).all(watermark.lastTurnId, upToTurnId, now - BACKFILL_DAYS * DAY_MS, JSON.stringify(watermark.alreadyCountedTurnIds)) as
    Omit<UsageBucket, 'runner'>[];
  const buckets = rows.map((row): UsageBucket => ({ ...row, runner: providerOf(row.subscriptionId) }));
  for (let at = 0; at === 0 || at < buckets.length; at += CHUNK) {
    send({ type: 'usage.backfill', upToTurnId, buckets: buckets.slice(at, at + CHUNK), final: at + CHUNK >= buckets.length });
  }
}
