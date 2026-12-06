// Test-only: never imported by a program.
import type { DatabaseSync } from 'node:sqlite';
import { GLOBAL_MIGRATIONS, GlobalStore, migrate, openDatabase, type SqlConnection } from '../index';
import type { Migration } from '../migrations/runner';

/** A `(table, entityId)` a store announced for the change bus. */
type Announced = readonly [table: string, entityId: string | number];

/**
 * `db` in the shape a store takes, with no statement cache, so every statement a store runs goes through `db` itself:
 * hand it the counting handle `withinBudget` gives and each query is counted and its plan checked. Each change a
 * store announces is pushed onto `announced`.
 */
export function plainConnection(db: DatabaseSync, announced: Announced[] = []): SqlConnection {
  return {
    db,
    prepare: (sql) => db.prepare(sql),
    transaction<T>(work: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    changed: (table, entityId) => announced.push([table, entityId]),
  };
}

/** An in-memory `global.db`, migrated through `migrations` (all of them unless given). */
export function migratedGlobalDb(migrations: readonly Migration[] = GLOBAL_MIGRATIONS): DatabaseSync {
  const db = openDatabase(':memory:');
  migrate(plainConnection(db), migrations);
  return db;
}

/** A store over `db` whose clock reads `clock.now`, so a test moves time by assigning it; its announced changes go to `announced`. */
export function storeAt(db: DatabaseSync, clock: { now: number }, announced?: Announced[]): GlobalStore {
  return new GlobalStore(plainConnection(db, announced), () => clock.now);
}
