import type { SQLInputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';

/**
 * Runs one write statement in its own `BEGIN IMMEDIATE` transaction and, when it changed a row, records
 * `(table, entityId)` for the change bus. True when a row changed.
 */
export function writeOne(conn: SqlConnection, table: string, entityId: string | number, sql: string, ...params: SQLInputValue[]): boolean {
  return conn.transaction(() => {
    const changed = Number(conn.prepare(sql).run(...params).changes) > 0;
    if (changed) conn.changed(table, entityId);
    return changed;
  });
}

/** SQLite's 0/1 for a flag. */
export const flag = (value: boolean): number => (value ? 1 : 0);

/** A row a `RETURNING id` gives back: the change bus announces a table's integer id, not a natural key. */
export type IdRow = {
  readonly id: number;
};
