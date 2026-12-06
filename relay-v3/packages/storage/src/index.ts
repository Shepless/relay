import { LIFECYCLE_STATES } from '@relay-v3/contract';
import { DatabaseSync } from 'node:sqlite';

/** Opens a SQLite database with the pragmas every v3 connection must carry. */
export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  return db;
}

/** A `CHECK` clause that keeps a column to the lifecycle states the contract names. */
export function lifecycleCheck(column: string): string {
  return `CHECK (${column} IN (${LIFECYCLE_STATES.map((state) => `'${state}'`).join(', ')}))`;
}
