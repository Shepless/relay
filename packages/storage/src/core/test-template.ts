import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Migration, migrate } from '../migrations/runner';
import { openConnection } from './connection';

type Conn = ReturnType<typeof openConnection>;

const templates = new Map<readonly Migration[], string>();
let templateDir: string | null = null;

const enabled = (): boolean => process.env.VITEST === 'true' && process.env.RELAY_NO_DB_TEMPLATE !== '1';

/** Builds (once per worker and migration list) a fully migrated, checkpointed database file to copy from. */
function templateFor(migrations: readonly Migration[]): string {
  const cached = templates.get(migrations);
  if (cached) return cached;
  if (!templateDir) {
    templateDir = mkdtempSync(join(tmpdir(), 'relay-db-template-'));
    process.on('exit', () => rmSync(templateDir as string, { recursive: true, force: true }));
  }
  const file = join(templateDir, `${templates.size}.db`);
  const conn = openConnection(file);
  try {
    migrate(conn, migrations);
    // Fold the WAL into the file so copying the file alone carries the whole schema.
    conn.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    conn.db.close();
  }
  templates.set(migrations, file);
  return file;
}

/**
 * Test-only shortcut for a brand-new database file: copies a pre-migrated template instead of replaying every
 * migration. Returns null (so the caller opens normally) outside Vitest, for `:memory:`, and for any file that already
 * exists, so upgrade and reopen tests still run real migrations. A custom `now` gets the same `applied_at` sequence a
 * real replay would have recorded.
 */
export function openFromTemplate(path: string, migrations: readonly Migration[], now: () => number): Conn | null {
  if (!enabled() || path === ':memory:' || existsSync(path) || !existsSync(dirname(path))) return null;
  copyFileSync(templateFor(migrations), path);
  const conn = openConnection(path);
  if (now !== Date.now) {
    try {
      conn.transaction(() => {
        const update = conn.prepare('UPDATE schema_migrations SET applied_at = ? WHERE version = ?');
        for (const { version } of migrations) update.run(now(), version);
      });
    } catch (error) {
      conn.db.close();
      throw error;
    }
  }
  return conn;
}
