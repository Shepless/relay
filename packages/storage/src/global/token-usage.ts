import type { SqlConnection } from '../migrations/runner';

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 95;
/** The one anonymous project row every project but the reader's own folds into. */
const OTHER_PROJECTS = { projectId: '__other__', projectName: 'Other projects' };

type UsageRole = 'lead' | 'delivery' | 'playbook' | 'other';

/** One day's counters for a (subscription, runner, model, role) of a project; `cacheDenomTokens` counts only turns that reported cache telemetry. */
interface UsageBucket {
  readonly dayUtc: string;
  readonly subscriptionId: string;
  readonly runner: string;
  readonly model: string;
  readonly role: UsageRole;
  readonly turns: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheDenomTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly partialTurns: number;
}

interface Counters {
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  partialTurns: number;
  cacheHitRate: number | null;
}

type Acc = Omit<Counters, 'cacheHitRate'> & { cacheDenomTokens: number };

interface UsageRow {
  dayUtc: string;
  projectId: string;
  projectName: string | null;
  subscriptionId: string;
  label: string | null;
  runner: string;
  model: string;
  role: UsageRole;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheDenomTokens: number;
  outputTokens: number;
  costUsd: number;
  partialTurns: number;
}

const COUNTER_KEYS = ['turns', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheDenomTokens', 'outputTokens', 'costUsd', 'partialTurns'] as const;

function emptyAcc(): Acc {
  return { turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheDenomTokens: 0, outputTokens: 0, costUsd: 0, partialTurns: 0 };
}

function add(acc: Acc, row: UsageRow): Acc {
  for (const key of COUNTER_KEYS) acc[key] += row[key];
  return acc;
}

/** Cache reads over everything the cache-reporting turns read, written or sent fresh; `null` when no turn reported it. */
function counters(acc: Acc): Counters {
  const { cacheDenomTokens, ...rest } = acc;
  return { ...rest, cacheHitRate: cacheDenomTokens === 0 ? null : Math.min(1, acc.cacheReadTokens / cacheDenomTokens) };
}

/** Folds `rows` into one accumulator per `keyOf` value, in first-seen order. */
function group(rows: readonly UsageRow[], keyOf: (row: UsageRow) => string): Map<string, Acc> {
  const out = new Map<string, Acc>();
  for (const row of rows) {
    const key = keyOf(row);
    out.set(key, add(out.get(key) ?? emptyAcc(), row));
  }
  return out;
}

/** One row per project; with `ownProjectId`, that project's row and then every other project's counts summed as one. */
function byProject(rows: readonly UsageRow[], ownProjectId: string | undefined) {
  const named = ownProjectId === undefined ? rows : rows.filter((r) => r.projectId === ownProjectId);
  const others = ownProjectId === undefined ? [] : rows.filter((r) => r.projectId !== ownProjectId);
  const names = new Map(named.map((r) => [r.projectId, r.projectName ?? r.projectId]));
  const out = [...group(named, (r) => r.projectId)].map(([projectId, acc]) => ({ projectId, projectName: names.get(projectId) ?? projectId, ...counters(acc) }));
  if (others.length > 0) out.push({ ...OTHER_PROJECTS, ...counters(others.reduce(add, emptyAcc())) });
  return out;
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const UPSERT_BUCKET = `INSERT INTO token_usage_daily (day_utc, project_id, subscription_id, runner, model, role, turns, input_tokens,
    cache_read_tokens, cache_write_tokens, cache_denom_tokens, output_tokens, cost_usd, partial_turns)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (day_utc, project_id, subscription_id, runner, model, role) DO UPDATE SET
    turns = turns + excluded.turns, input_tokens = input_tokens + excluded.input_tokens,
    cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
    cache_denom_tokens = cache_denom_tokens + excluded.cache_denom_tokens, output_tokens = output_tokens + excluded.output_tokens,
    cost_usd = cost_usd + excluded.cost_usd, partial_turns = partial_turns + excluded.partial_turns`;

/**
 * The host-wide daily token ledger. Exact-once per turn: a per-project watermark holds every turn id at or below it as
 * counted, and the inflight table holds the few turns above it that finished before an older concurrent turn did.
 * Reads never leave `global.db`, so a usage screen wakes no engine.
 */
export class TokenUsageStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** What the ledger already holds for `projectId`, for an engine to backfill only what is missing. */
  watermark(projectId: string): { lastTurnId: number; alreadyCountedTurnIds: number[] } {
    const last = this.lastTurnId(projectId);
    const inflight = this.conn
      .prepare('SELECT turn_id AS turnId FROM token_usage_inflight_turns WHERE project_id = ? ORDER BY turn_id')
      .all(projectId) as unknown as { turnId: number }[];
    return { lastTurnId: last, alreadyCountedTurnIds: inflight.map((row) => row.turnId) };
  }

  /**
   * Counts one finished turn once. `minActiveTurnId` is the oldest turn still running (`null` when none): every turn
   * below it is terminal, so the watermark may rise to just under it. Returns false for a turn already counted.
   */
  recordTurn(projectId: string, input: { turnId: number; minActiveTurnId: number | null; bucket: UsageBucket }): boolean {
    return this.conn.transaction(() => {
      const last = this.lastTurnId(projectId);
      if (input.turnId <= last || this.isInflight(projectId, input.turnId)) return false;
      this.upsert(projectId, input.bucket);
      this.conn.prepare('INSERT INTO token_usage_inflight_turns (project_id, turn_id) VALUES (?, ?)').run(projectId, input.turnId);
      const highest = (this.conn
        .prepare('SELECT MAX(turn_id) AS id FROM token_usage_inflight_turns WHERE project_id = ?')
        .get(projectId) as { id: number }).id;
      this.advance(projectId, input.minActiveTurnId === null ? highest : input.minActiveTurnId - 1);
      return true;
    });
  }

  /**
   * Adds one crash-recovery backfill chunk, a range of turn ids ending at `upToTurnId`, and moves the watermark there in
   * the same transaction: a backfill cut short resumes after its last whole chunk, so no turn is counted twice.
   */
  applyBackfill(projectId: string, input: { upToTurnId: number; buckets: readonly UsageBucket[] }): boolean {
    return this.conn.transaction(() => {
      if (input.upToTurnId <= this.lastTurnId(projectId)) return false;
      for (const bucket of input.buckets) this.upsert(projectId, bucket);
      this.advance(projectId, input.upToTurnId);
      return true;
    });
  }

  /**
   * Forgets everything counted for `projectId`: its watermark, its inflight turns and its ledger days. For a restored
   * `project.db`, whose turn ids no longer follow the watermark's: the next wake backfills the restored turns afresh.
   */
  resetWatermark(projectId: string): void {
    this.conn.transaction(() => {
      this.conn.prepare('DELETE FROM token_usage_daily WHERE project_id = ?').run(projectId);
      this.conn.prepare('DELETE FROM token_usage_inflight_turns WHERE project_id = ?').run(projectId);
      this.conn.prepare('DELETE FROM token_usage_watermarks WHERE project_id = ?').run(projectId);
    });
  }

  /**
   * The last `days` UTC days (today included), host-wide, with every day present even when it burned nothing. With
   * `ownProjectId`, `byProject` names that project alone and folds the rest into one row, so its reader learns no other
   * project's name or id.
   */
  summary(days: 7 | 30 | 90 = 30, ownProjectId?: string) {
    const untilMs = this.now();
    const sinceDayUtc = dayOf(untilMs - (days - 1) * DAY_MS);
    const rows = this.conn
      .prepare(
        `SELECT u.day_utc AS dayUtc, u.project_id AS projectId, p.name AS projectName, u.subscription_id AS subscriptionId,
          s.label AS label, u.runner, u.model, u.role, u.turns, u.input_tokens AS inputTokens, u.cache_read_tokens AS cacheReadTokens,
          u.cache_write_tokens AS cacheWriteTokens, u.cache_denom_tokens AS cacheDenomTokens, u.output_tokens AS outputTokens,
          u.cost_usd AS costUsd, u.partial_turns AS partialTurns
        FROM token_usage_daily u LEFT JOIN projects p ON p.id = u.project_id LEFT JOIN subscriptions s ON s.id = u.subscription_id
        WHERE u.day_utc >= ?`,
      )
      .all(sinceDayUtc) as unknown as UsageRow[];

    const bySubscription = [...group(rows, (r) => r.subscriptionId)].map(([subscriptionId, acc]) => {
      const mine = rows.filter((r) => r.subscriptionId === subscriptionId);
      const first = mine[0] as UsageRow;
      return {
        subscriptionId,
        label: first.label ?? subscriptionId,
        providerKey: first.runner,
        ...counters(acc),
        byModel: [...group(mine, (r) => r.model)].map(([model, modelAcc]) => ({ model: model === '' ? null : model, ...counters(modelAcc) })),
      };
    });
    const dayGroups = group(rows, (r) => r.dayUtc);
    const daily = Array.from({ length: days }, (_, i) => {
      const dayUtc = dayOf(untilMs - (days - 1 - i) * DAY_MS);
      const dayRows = rows.filter((r) => r.dayUtc === dayUtc);
      return {
        dayUtc,
        ...counters(dayGroups.get(dayUtc) ?? emptyAcc()),
        bySubscription: [...group(dayRows, (r) => r.subscriptionId)].map(([subscriptionId, acc]) => ({
          subscriptionId, inputTokens: acc.inputTokens, outputTokens: acc.outputTokens, cacheReadTokens: acc.cacheReadTokens, cacheWriteTokens: acc.cacheWriteTokens,
        })),
      };
    });
    return {
      days,
      sinceDayUtc,
      untilDayUtc: dayOf(untilMs),
      totals: counters(rows.reduce(add, emptyAcc())),
      bySubscription,
      byProject: byProject(rows, ownProjectId),
      byRole: [...group(rows, (r) => r.role)].map(([role, acc]) => ({ role: role as UsageRole, ...counters(acc) })),
      daily,
    };
  }

  /** Drops days past the 95-day retention window; returns how many ledger rows went. */
  prune(): number {
    const cutoff = dayOf(this.now() - RETENTION_DAYS * DAY_MS);
    return Number(this.conn.prepare('DELETE FROM token_usage_daily WHERE day_utc < ?').run(cutoff).changes);
  }

  private lastTurnId(projectId: string): number {
    const row = this.conn.prepare('SELECT last_turn_id AS id FROM token_usage_watermarks WHERE project_id = ?').get(projectId) as { id: number } | undefined;
    return row?.id ?? 0;
  }

  private isInflight(projectId: string, turnId: number): boolean {
    return this.conn.prepare('SELECT 1 AS hit FROM token_usage_inflight_turns WHERE project_id = ? AND turn_id = ?').get(projectId, turnId) !== undefined;
  }

  /** Raises the watermark to `to` (never lowers it) and forgets the inflight turns it now covers. */
  private advance(projectId: string, to: number): void {
    this.conn
      .prepare(`INSERT INTO token_usage_watermarks (project_id, last_turn_id, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (project_id) DO UPDATE SET last_turn_id = MAX(last_turn_id, excluded.last_turn_id), updated_at = excluded.updated_at`)
      .run(projectId, Math.max(0, to), this.now());
    this.conn
      .prepare('DELETE FROM token_usage_inflight_turns WHERE project_id = ? AND turn_id <= (SELECT last_turn_id FROM token_usage_watermarks WHERE project_id = ?)')
      .run(projectId, projectId);
  }

  private upsert(projectId: string, b: UsageBucket): void {
    this.conn
      .prepare(UPSERT_BUCKET)
      .run(b.dayUtc, projectId, b.subscriptionId, b.runner, b.model, b.role, b.turns, b.inputTokens, b.cacheReadTokens, b.cacheWriteTokens, b.cacheDenomTokens, b.outputTokens, b.costUsd, b.partialTurns);
  }
}
