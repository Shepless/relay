// What the engine tells the host's token ledger (`global.db`): the oldest turn still queued, running or unwinding (the
// ledger's watermark may never pass it), the role a session's turns count under, and the backfill of terminal turns the ledger missed
// (a crash, an upgrade). Live turns and the backfill classify with the one SQL expression below.
import type { EngineToServer } from '@relay-v3/contract';
import { pairedSessionSql, type SqlConnection } from '@relay-v3/storage';

/** One day's counters for a (subscription, runner, model, role), as `usage.turn` and `usage.backfill` carry them. */
export type UsageBucket = Extract<EngineToServer, { type: 'usage.turn' }>['bucket'];

const DAY_MS = 86_400_000;
const BACKFILL_DAYS = 90;
const CHUNK = 500;

/** Match the live chat route, including on databases that predate primary identity guards. */
const livePrimarySql = `s.is_primary_lead = 1 AND s.parent_session_id IS NULL AND s.dispatch_id IS NULL
  AND s.ended_at IS NULL AND s.archived_at IS NULL AND s.state <> 'closed' AND NOT ${pairedSessionSql('s.id')}`;
export const liveLeadChatSql = `SELECT s.id FROM sessions AS s WHERE ${livePrimarySql}`;

export const usageRoleSql = `CASE
  WHEN ${livePrimarySql} THEN 'lead'
  WHEN r.workflow_kind = 'delivery' OR r.slice_id IS NOT NULL THEN 'delivery'
  WHEN r.workflow_kind = 'thinking' THEN 'playbook'
  ELSE 'other' END`;

/** Joins a session `s` to the run `r` its dispatch belongs to, for `usageRoleSql`. */
export const USAGE_ROLE_JOINS = `LEFT JOIN step_dispatches AS d ON d.id = s.dispatch_id LEFT JOIN runs AS r ON r.id = d.run_id`;

/** Named explicitly (and worded as the index's own WHERE, which SQLite matches textually): unforced, SQLite walks `turns` by rowid from the oldest finished turn instead of the few active ones. */
export const MIN_ACTIVE_TURN_SQL = `SELECT min(id) AS id FROM turns INDEXED BY turns_active WHERE state = 'queued' OR state = 'running'`;

/**
 * Turns whose prompt is still in flight, by database. The owner's stop marks a turn `stopped` (terminal, with no tokens
 * yet) before its runner answers, so the table alone would let a newer turn's report move the ledger's watermark past
 * one whose usage is still to come.
 */
const unwinding = new WeakMap<SqlConnection, Set<number>>();

/** Holds `turnId` as active until the returned release is called, whatever state its row is in. */
export function holdTurnActive(conn: SqlConnection, turnId: number): () => void {
  const held = unwinding.get(conn) ?? new Set<number>();
  unwinding.set(conn, held);
  held.add(turnId);
  return () => void held.delete(turnId);
}

/** The oldest turn still queued, running or unwinding, through the partial index `turns_active`; null when none. */
export function minActiveTurnId(conn: SqlConnection): number | null {
  const row = conn.prepare(MIN_ACTIVE_TURN_SQL).get() as { id: number | null };
  const ids = [...(unwinding.get(conn) ?? [])];
  if (row.id !== null) ids.push(Number(row.id));
  return ids.length === 0 ? null : Math.min(...ids);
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

/** The last turn of the next page of at most `CHUNK` recent terminal turns past `cursor` (and how many it holds). */
const PAGE_END = `SELECT max(id) AS id, count(*) AS n FROM (SELECT id FROM turns WHERE id > ? AND id <= ? AND state IN ('done', 'failed', 'stopped') AND ended_at >= ? ORDER BY id LIMIT ${CHUNK})`;

/**
 * Sends the host the terminal turns its ledger missed, as `usage.backfill` chunks, the last one `final`. Each chunk is
 * a range of turn ids (at most 500 turns, so at most 500 buckets) and carries the id its range ends at: the host counts
 * and moves its watermark per chunk, so a backfill cut short resumes after the last chunk and never counts one twice.
 * Only turns older than the oldest active one are taken (an active turn reports itself live and the watermark may not
 * pass it); the watermark still moves up to the newest of them when none is recent enough to count, so old turns are
 * never scanned twice. A `final` chunk is always sent, even when empty: it tells the host the backfill is over.
 * `providerOf` names the provider of a subscription (its bucket's `runner`).
 */
export function backfillTurnUsage(
  conn: SqlConnection, watermark: UsageWatermark, now: number, send: (message: EngineToServer) => void, providerOf: (subscriptionId: string) => string,
): void {
  const active = minActiveTurnId(conn);
  const ceiling = active === null ? Number.MAX_SAFE_INTEGER : active - 1;
  const newest = (conn.prepare(NEWEST_TERMINAL).get(watermark.lastTurnId, ceiling) as { id: number | null }).id;
  if (newest === null) {
    send({ type: 'usage.backfill', upToTurnId: watermark.lastTurnId, buckets: [], final: true });
    return;
  }
  const since = now - BACKFILL_DAYS * DAY_MS;
  const counted = JSON.stringify(watermark.alreadyCountedTurnIds);
  let cursor = watermark.lastTurnId;
  for (let final = false; !final; ) {
    const page = conn.prepare(PAGE_END).get(cursor, Number(newest), since) as { id: number | null; n: number };
    final = page.n < CHUNK;
    const upToTurnId = final || page.id === null ? Number(newest) : Number(page.id);
    const rows = conn.prepare(BUCKETS).all(cursor, upToTurnId, since, counted) as Omit<UsageBucket, 'runner'>[];
    send({ type: 'usage.backfill', upToTurnId, buckets: rows.map((row): UsageBucket => ({ ...row, runner: providerOf(row.subscriptionId) })), final });
    cursor = upToTurnId;
  }
}
