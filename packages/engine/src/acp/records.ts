// What an ACP session writes to `project.db`: its session row, the runner process it is alive in, its turns (each
// stamped with the dispatch it ran for, so cost is attributed by a real FK), the raw items it streamed (large payloads
// in blobs/) and the files each turn changed. Each write runs in its own transaction and announces the row it wrote on
// the change bus. An item is two: its upsert (revision), then its payload (ItemPayloads' own transaction); a crash
// between them leaves the bumped revision with the payload before it, which the item's next revision merges onto.
import { estimateCost, type DispatchId, type RunnerDialect, type StoredTurnCostSource } from '@relay-v3/contract';
import { ItemPayloads, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import type { SQLInputValue } from 'node:sqlite';
import { assertOtherAgent } from '../views/primary-lead';
import { inviteOwners } from './invitation';
import { USAGE_ROLE_JOINS, usageRoleSql, type UsageBucket } from './usage-sync';
import { settleWakeClaims } from './wakes';

const OPEN_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, speed, dispatch_id, state, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) ON CONFLICT (id) DO NOTHING`;
const RESUME_SESSION = `UPDATE sessions SET runner_kind = ?, model_id = ?, effort = ?, speed = ?, updated_at = ?
  WHERE id = ? AND dispatch_id IS ? AND agent_name = ? COLLATE NOCASE`;
const SET_THREAD = 'UPDATE sessions SET external_thread_id = ?, updated_at = ? WHERE id = ?';
const ROLE_OF = `SELECT ${usageRoleSql} AS role FROM sessions AS s ${USAGE_ROLE_JOINS} WHERE s.id = ?`;
const SLICE_OF = 'SELECT r.slice_id AS sliceId FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ?';

/** A pid left by a process that died with the engine is reused by the new one. */
const ADD_PROCESS = `INSERT INTO active_processes (pid, kind, dispatch_id, session_id, command, started_at) VALUES (?, 'runner', ?, ?, ?, ?)
  ON CONFLICT (pid) DO UPDATE SET kind = excluded.kind, dispatch_id = excluded.dispatch_id, session_id = excluded.session_id,
    command = excluded.command, started_at = excluded.started_at`;
const DROP_PROCESS = 'DELETE FROM active_processes WHERE pid = ? AND session_id = ?';

const START_TURN = `INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, runner_kind, model_id, effort, created_at, started_at)
  VALUES (?, ?, (SELECT coalesce(max(ordinal), 0) + 1 FROM turns WHERE session_id = ?), ?, 'running', ?, ?, ?, ?, ?) RETURNING id`;
/** A turn opened before it ran (a queued owner message) is stamped with what it runs on once it does. */
const STAMP_TURN = 'UPDATE turns SET runner_kind = ?, model_id = ?, effort = ? WHERE id = ?';
/**
 * A turn the owner stopped (or a steer interrupted) stays stopped, and keeps why, however its runner then answered. It
 * waited from when it was opened until its prompt was sent.
 */
const FINISH_TURN = `UPDATE turns SET state = CASE WHEN state = 'stopped' THEN state ELSE ? END,
    stop_reason = coalesce(CASE WHEN state = 'stopped' THEN stop_reason END, ?), input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
    cache_write_tokens = ?, thought_tokens = ?, cost_usd = ?, cost_source = ?, context_used = ?, context_size = ?, active_ms = ?,
    wait_ms = max(0, ? - created_at), telemetry_quality = ?, ended_at = ?
  WHERE id = ? RETURNING state`;

/** The smallest context, in tokens and as a share of the window, whose sharp fall is read as the provider compacting it. */
const COMPACTION_MIN_TOKENS = 100_000;
const COMPACTION_MIN_SHARE = 0.25;
/** A context at or below this share of the one before fell sharply. */
const COMPACTION_KEPT_SHARE = 0.65;
/** The context the session's finished turn before turn `?2` ended on, and when that turn ended. */
const PRIOR_CONTEXT = `SELECT context_used AS used, coalesce(ended_at, created_at) AS since FROM turns
  WHERE session_id = ?1 AND ordinal < (SELECT ordinal FROM turns WHERE id = ?2) AND state IN ('done', 'completed') AND context_used IS NOT NULL
  ORDER BY ordinal DESC LIMIT 1`;
/**
 * A `model_switch` item (a move, or a compaction Relay recorded itself) alive between `?2` and `?3`: it explains a fall in
 * context. One last marked in the same millisecond the prior turn ended counts, as it is marked right after that turn.
 */
const SWITCH_BETWEEN = `SELECT 1 AS yes FROM items WHERE session_id = ?1 AND item_key >= 'model_switch:' AND item_key < 'model_switch;'
  AND kind = 'model_switch' AND updated_at >= ?2 AND created_at <= ?3 LIMIT 1`;
const COUNT_AUTO_COMPACTION = 'UPDATE sessions SET auto_compactions = auto_compactions + 1 WHERE id = ?';

/** A new item takes the session's next ordinal; one seen before (by key) is revised in place. */
const INSERT_ITEM = `INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, created_at, updated_at)
  VALUES (?, ?, ?, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?), ?, ?, ?)`;
const UPSERT_ITEM = `${INSERT_ITEM}
  ON CONFLICT (session_id, item_key) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at
  RETURNING id, revision`;

const ADD_FILE_CHANGE = `INSERT INTO file_changes (turn_id, dispatch_id, slice_id, path, added, removed, at) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (turn_id, path) DO UPDATE SET added = added + excluded.added, removed = removed + excluded.removed, at = excluded.at
  RETURNING id`;

/** A finished turn as the host's token ledger counts it: its id and its day's bucket of one turn. */
export interface TurnUsage {
  readonly turnId: number;
  readonly bucket: UsageBucket;
}

type NormalizedUsage = ReturnType<RunnerDialect['normalizeUsage']>;

/** Who a session is, as its row records it. */
export interface SessionIdentity {
  readonly sessionId: string;
  readonly isolatedReview?: boolean;
  readonly agentName: string;
  /** The subscription the session runs on (`sessions.runner_kind`). */
  readonly runner: string;
  /** The provider of that subscription; the subscription's own id when not given (a built-in's is its provider's). */
  readonly providerKey?: string;
  readonly model: string;
  readonly effort: string | null;
  readonly speed: string | null;
  readonly dispatchId: DispatchId | null;
}

/** How a turn ended. */
export interface TurnEnd {
  readonly state: 'done' | 'failed';
  readonly stopReason: string | null;
  readonly usage: NormalizedUsage | null;
  /** Set on a failed turn when the provider refused the account itself: signed out, out of quota or throttled. */
  readonly accountRefused?: true;
  /** Isolated results are returned for validation only. Neither the answer nor the counters are transcript items. */
  readonly answer?: string;
  readonly bytes?: { readonly prompt: number; readonly answer: number; readonly stdout: number; readonly stderr: number };
}

/** How full the runner's context window was after a turn (its latest ACP `usage_update`). */
export interface TurnContext {
  readonly used: number;
  readonly size: number;
}

/** What a turn measured as it ran: when its prompt was sent, and the context it ended on, when the runner said. */
export interface TurnMeasures {
  readonly promptStartedAt: number;
  readonly context: TurnContext | null;
}

type TurnTokens = Parameters<typeof estimateCost>[1];

/** A turn's input, output, cache-read, cache-write and thought tokens as `turns` stores them: one not reported is 0. */
function tokensOf(usage: NormalizedUsage | null): TurnTokens {
  return {
    inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0, cacheReadTokens: usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage?.cacheWriteTokens ?? 0, thoughtTokens: usage?.thoughtTokens ?? 0,
  };
}

/** The prompt tokens a turn adds to the cache-hit denominator: cache hits are measured only over turns that reported cache telemetry. */
function cacheDenomOf(quality: string, tokens: TurnTokens): number {
  return quality === 'full' || tokens.cacheReadTokens > 0 ? tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens : 0;
}

/**
 * What a turn cost and how that is known: the model's list price for its own tokens, never a runner's dollar counter
 * (those are cumulative across a session); uncosted ($0, no source) when it used none or Relay does not price the model.
 */
function turnCost(model: string, tokens: TurnTokens): { usd: number; source: StoredTurnCostSource | null } {
  const estimate = estimateCost(model, tokens);
  return estimate.costSource === 'estimated' && estimate.costUsd > 0 ? { usd: estimate.costUsd, source: 'estimated' } : { usd: 0, source: null };
}

export class SessionRecords {
  private readonly payloads: ItemPayloads;
  /** The slice the session's dispatch belongs to, read once: every file change carries it. */
  private readonly sliceId: string | null;
  /** What the session's turns count under in the host's token ledger, resolved once. */
  private readonly role: UsageBucket['role'];

  constructor(private readonly conn: SqlConnection, blobs: BlobStore, private readonly who: SessionIdentity, private readonly now: () => number) {
    this.payloads = new ItemPayloads(conn, blobs, now);
    const at = now();
    // A runner can refresh a saved route, but cannot create a Lead or take over a chat for a dispatch.
    this.role = conn.transaction(() => {
      const { sessionId, agentName, runner, model, effort, speed, dispatchId } = who;
      const resumed = !who.isolatedReview && conn.prepare(RESUME_SESSION).run(runner, model, effort, speed, at, sessionId, dispatchId, agentName).changes;
      if (dispatchId !== null || !resumed) assertOtherAgent(agentName);
      if (!resumed) {
        const opened = conn.prepare(OPEN_SESSION).run(sessionId, agentName, runner, model, effort, speed, dispatchId, at, at);
        if (!opened.changes) throw new Error('The saved session belongs to a different agent or dispatch');
      }
      conn.changed('sessions', sessionId);
      return (conn.prepare(ROLE_OF).get(sessionId) as { role: UsageBucket['role'] }).role;
    });
    this.sliceId = who.dispatchId === null ? null
      : ((conn.prepare(SLICE_OF).get(who.dispatchId) as { sliceId: string | null } | undefined)?.sliceId ?? null);
  }

  closeReview(): void {
    if (!this.who.isolatedReview) return;
    this.write('sessions', this.who.sessionId,
      "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = ?1 WHERE id = ?2", this.now(), this.who.sessionId);
  }

  threadStarted(externalThreadId: string): void {
    this.write('sessions', this.who.sessionId, SET_THREAD, externalThreadId, this.now(), this.who.sessionId);
  }

  processStarted(pid: number, command: string): void {
    this.write('active_processes', pid, ADD_PROCESS, pid, this.who.dispatchId, this.who.sessionId, command, this.now());
  }

  processExited(pid: number): void {
    this.write('active_processes', pid, DROP_PROCESS, pid, this.who.sessionId);
  }

  /** Opens the session's next turn, stamped with its dispatch and the runner, model and effort it runs on; returns its id. */
  startTurn(source: string): number {
    const at = this.now();
    const { sessionId, dispatchId, runner, model, effort } = this.who;
    return this.conn.transaction(() => {
      const id = Number((this.conn.prepare(START_TURN).get(sessionId, dispatchId, sessionId, source, runner, model, effort, at, at) as { id: number }).id);
      this.conn.changed('turns', id);
      return id;
    });
  }

  /** Stamps turn `turnId`, opened before it ran, with the runner, model and effort it runs on. */
  runTurn(turnId: number): void {
    const { runner, model, effort } = this.who;
    this.write('turns', turnId, STAMP_TURN, runner, model, effort, turnId);
  }

  /** Records how turn `turnId` ended; returns what it adds to the host's token ledger. */
  finishTurn(turnId: number, end: TurnEnd, measures: TurnMeasures): TurnUsage {
    const { promptStartedAt, context } = measures;
    const at = this.now();
    const tokens = tokensOf(end.usage);
    const cost = turnCost(this.who.model, tokens);
    const quality = end.usage?.quality ?? 'partial';
    this.conn.transaction(() => {
      const row = this.conn.prepare(FINISH_TURN).get(end.state, end.stopReason, tokens.inputTokens, tokens.outputTokens,
        tokens.cacheReadTokens, tokens.cacheWriteTokens, tokens.thoughtTokens, cost.usd, cost.source,
        context?.used ?? null, context?.size ?? null, Math.max(0, at - promptStartedAt), promptStartedAt, quality, at, turnId,
      ) as { state: string } | undefined;
      if (!row) return;
      this.conn.changed('turns', turnId);
      // A turn the owner stopped, or one its runner cancelled, has not handled the mail it carried.
      settleWakeClaims(this.conn, turnId, row.state === 'done' && end.stopReason !== 'cancelled' ? at : null);
      if (row.state === 'done' && context) this.countAutoCompaction(turnId, context, at);
    });
    const cacheDenomTokens = cacheDenomOf(quality, tokens);
    return {
      turnId,
      bucket: {
        dayUtc: new Date(at).toISOString().slice(0, 10), subscriptionId: this.who.runner, runner: this.who.providerKey ?? this.who.runner, model: this.who.model, role: this.role,
        turns: 1, inputTokens: tokens.inputTokens, cacheReadTokens: tokens.cacheReadTokens, cacheWriteTokens: tokens.cacheWriteTokens, cacheDenomTokens,
        outputTokens: tokens.outputTokens, costUsd: cost.usd, partialTurns: quality === 'full' ? 0 : 1,
      },
    };
  }

  /** Counts a compaction the provider made on its own, seen as a large context falling sharply since the turn before, with no switch to explain it. */
  private countAutoCompaction(turnId: number, { used, size }: TurnContext, at: number): void {
    if (used <= 0 || size <= 0) return;
    const { sessionId } = this.who;
    const prior = this.conn.prepare(PRIOR_CONTEXT).get(sessionId, turnId) as { used: number; since: number } | undefined;
    if (!prior || prior.used < Math.max(COMPACTION_MIN_TOKENS, COMPACTION_MIN_SHARE * size) || used > COMPACTION_KEPT_SHARE * prior.used) return;
    if (this.conn.prepare(SWITCH_BETWEEN).get(sessionId, prior.since, at)) return;
    this.conn.prepare(COUNT_AUTO_COMPACTION).run(sessionId);
    this.conn.changed('sessions', sessionId);
  }

  inviteOwners(turnId: number): boolean {
    const { sessionId } = this.who;
    return inviteOwners(this.conn, sessionId, turnId, (question) => {
      const at = this.now();
      const key = `question:${turnId}:owners`;
      // Insert only. A collision must never revise another card or replace its blob.
      const id = Number(this.conn.prepare(INSERT_ITEM).run(sessionId, turnId, key, sessionId, question.sessionUpdate, at, at).lastInsertRowid);
      this.payloads.writeWithin(id, JSON.stringify(question));
      return id;
    });
  }

  /** Writes item `key` of `turnId`; a revision of an item seen before merges onto what it held. */
  item(turnId: number, key: string, kind: string, payload: Readonly<Record<string, unknown>>): void {
    const { id, revision } = this.upsertItem(turnId, key, kind);
    const before = revision > 1 ? this.payloads.read(id) : null;
    const merged = before === null ? payload : { ...(JSON.parse(before) as Record<string, unknown>), ...payload };
    // Announces the item once its payload is in, so a reader never sees the new revision without it.
    this.payloads.write(id, JSON.stringify(merged));
  }

  /**
   * Writes text run `key` of `turnId` whole (each write holds all of it, so nothing is read back): inline while it is
   * `streaming`, and to `blobs/` once, on its last write, when it is past the inline limit.
   */
  textRun(turnId: number, key: string, kind: string, text: string, streaming: boolean): void {
    const { id } = this.upsertItem(turnId, key, kind);
    this.payloads.write(id, JSON.stringify({ sessionUpdate: kind, text }), { streaming });
  }

  fileChanged(turnId: number, path: string, added: number, removed: number): void {
    this.conn.transaction(() => {
      const { id } = this.conn.prepare(ADD_FILE_CHANGE).get(turnId, this.who.dispatchId, this.sliceId, path, added, removed, this.now()) as { id: number };
      this.conn.changed('file_changes', id);
    });
  }

  private upsertItem(turnId: number, key: string, kind: string): { id: number; revision: number } {
    const at = this.now();
    return this.conn.transaction(() =>
      this.conn.prepare(UPSERT_ITEM).get(this.who.sessionId, turnId, key, this.who.sessionId, kind, at, at) as { id: number; revision: number });
  }

  /** One statement in its own transaction, announcing `table`'s `entityId` when it changed a row. */
  private write(table: string, entityId: string | number, sql: string, ...params: SQLInputValue[]): void {
    this.conn.transaction(() => {
      if (Number(this.conn.prepare(sql).run(...params).changes) > 0) this.conn.changed(table, entityId);
    });
  }
}
