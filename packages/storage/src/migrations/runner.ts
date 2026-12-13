import type { DatabaseSync, StatementSync } from 'node:sqlite';

/**
 * What a store and the migration runner need of a connection. A connection from `openConnection` is one; a test may
 * wrap a plain database in the same shape to count what a store runs.
 */
export interface SqlConnection {
  readonly db: DatabaseSync;
  prepare(sql: string): StatementSync;
  /** Runs `work` inside `BEGIN IMMEDIATE`, committing if it returns and rolling back if it throws. */
  transaction<T>(work: () => T): T;
  /** Records that the running transaction wrote `entityId` in `table`. */
  changed(table: string, entityId: string | number): void;
}

/**
 * One numbered, forward-only migration. Its SQL is compiled into the program (a migration module exports it), so a
 * bundled program carries its schema with it and never looks for files beside itself.
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  /**
   * Opt in for a migration that rebuilds a table other tables reference (SQLite's 12-step ALTER). It runs alone in its
   * own transaction with `PRAGMA foreign_keys = OFF` (a no-op inside a transaction, so set outside), and commits only if
   * `PRAGMA foreign_key_check` then finds no violation.
   */
  readonly disableForeignKeys?: boolean;
}

const SCHEMA_MIGRATIONS = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT`;

const label = ({ version, name }: Pick<Migration, 'version' | 'name'>): string => `${String(version).padStart(3, '0')}_${name}`;

/** Throws unless `migrations` is numbered 1 upwards with no gap. */
function checkNumbering(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new Error(`Migration ${label(migration)} breaks the numbering: expected version ${index + 1}`);
  });
}

/**
 * Brings the database up to the newest of `migrations` (numbered 1 upwards, forward-only), recording each applied
 * version in `schema_migrations`. Pending migrations apply in one `BEGIN IMMEDIATE` transaction, so a failure leaves
 * the database as it was and a concurrent opener sees either none or all of it; a `disableForeignKeys` migration is the
 * exception, committing the ones before it and then running alone in its own transaction. Running it again applies
 * nothing. Refuses a database whose recorded history is not exactly a prefix of `migrations` (newer than this code, a
 * renamed migration, or a gap). Returns how many migrations it applied.
 */
export function migrate(conn: SqlConnection, migrations: readonly Migration[], now: () => number = Date.now): number {
  checkNumbering(migrations);
  const applied = conn.transaction(() => {
    conn.db.exec(SCHEMA_MIGRATIONS);
    const rows = conn.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as unknown as Migration[];
    rows.forEach((row, index) => {
      const known = migrations[index];
      if (known?.version !== row.version || known.name !== row.name) {
        throw new Error(`Database has migration ${label(row)} where this program expects ${known ? label(known) : 'none'}`);
      }
    });
    return rows.length;
  });
  let count = 0;
  for (const batch of batches(migrations.slice(applied))) count += applyBatch(conn, batch, now);
  return count;
}

/** Splits `pending` so each foreign-key-disabling migration is a batch of its own and the rest stay together. */
function batches(pending: readonly Migration[]): Migration[][] {
  const out: Migration[][] = [];
  for (const migration of pending) {
    const last = out[out.length - 1];
    if (last && !migration.disableForeignKeys && !last[0]?.disableForeignKeys) last.push(migration);
    else out.push([migration]);
  }
  return out;
}

/**
 * Applies whatever of `batch` is still pending once the write lock is held, so a concurrent opener that got there first
 * leaves nothing to re-apply. Returns how many it applied.
 */
function applyBatch(conn: SqlConnection, batch: readonly Migration[], now: () => number): number {
  const rebuild = batch[0]?.disableForeignKeys === true;
  // The pragma is ignored inside a transaction, so it brackets the transaction and is always restored.
  if (rebuild) conn.db.exec('PRAGMA foreign_keys = OFF');
  try {
    return conn.transaction(() => {
      const { v: current } = conn.prepare('SELECT coalesce(max(version), 0) AS v FROM schema_migrations').get() as { v: number };
      const todo = batch.filter((migration) => migration.version > current);
      const record = conn.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
      for (const migration of todo) {
        conn.db.exec(migration.sql);
        record.run(migration.version, migration.name, now());
      }
      if (rebuild && todo.length > 0) {
        const violations = conn.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) throw new Error(`Migration ${label(batch[0] as Migration)} left ${violations.length} foreign key violations`);
      }
      return todo.length;
    });
  } finally {
    if (rebuild) conn.db.exec('PRAGMA foreign_keys = ON');
  }
}
