import type { DatabaseSync, StatementSync } from 'node:sqlite';

/**
 * A bounded least-recently-used cache of prepared statements, keyed by SQL text.
 * A `Map` keeps insertion order: a hit is re-inserted at the newest end, and at capacity the oldest entry is evicted.
 */
export class StatementCache {
  private readonly statements = new Map<string, StatementSync>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly capacity: number,
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError(`Statement cache capacity must be a positive integer, got ${capacity}`);
  }

  /** The prepared statement for `sql`, prepared once and reused until it becomes the least recently used at capacity. */
  get(sql: string): StatementSync {
    const cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    const statement = this.db.prepare(sql);
    if (this.statements.size >= this.capacity) this.statements.delete(this.statements.keys().next().value as string);
    this.statements.set(sql, statement);
    return statement;
  }
}
