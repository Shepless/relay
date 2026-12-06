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
 * version in `schema_migrations`. Everything pending applies in one `BEGIN IMMEDIATE` transaction, so a failure leaves
 * the database as it was and a concurrent opener sees either none or all of it. Running it again applies nothing.
 * Refuses a database whose recorded history is not exactly a prefix of `migrations` (newer than this code, a renamed
 * migration, or a gap). Returns how many migrations it applied.
 */
export function migrate(conn: SqlConnection, migrations: readonly Migration[], now: () => number = Date.now): number {
  checkNumbering(migrations);
  return conn.transaction(() => {
    conn.db.exec(SCHEMA_MIGRATIONS);
    const applied = conn.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as unknown as Migration[];
    applied.forEach((row, index) => {
      const known = migrations[index];
      if (known?.version !== row.version || known.name !== row.name) {
        throw new Error(`Database has migration ${label(row)} where this program expects ${known ? label(known) : 'none'}`);
      }
    });
    const pending = migrations.slice(applied.length);
    const record = conn.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    for (const migration of pending) {
      conn.db.exec(migration.sql);
      record.run(migration.version, migration.name, now());
    }
    return pending.length;
  });
}
