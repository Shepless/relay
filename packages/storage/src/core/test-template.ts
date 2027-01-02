import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { threadId } from 'node:worker_threads';
import { type Migration, migrate } from '../migrations/runner';
import { openConnection } from './connection';

type Conn = ReturnType<typeof openConnection>;

const templates = new Map<readonly Migration[], string>();
let ownDir: string | null = null;

const enabled = (): boolean => process.env.VITEST === 'true' && process.env.RELAY_NO_DB_TEMPLATE !== '1';

/**
 * The run's shared directory (`scripts/vitest-db-template.mjs` creates and removes it), or without one a directory of
 * this process's own, removed when it exits.
 */
function templateDir(): string {
  const shared = process.env.RELAY_DB_TEMPLATE_DIR;
  if (shared && existsSync(shared)) return shared;
  if (!ownDir) {
    const dir = mkdtempSync(join(tmpdir(), 'relay-db-template-'));
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
    ownDir = dir;
  }
  return ownDir;
}

/**
 * A fully migrated database file to copy from, named by what the migrations contain so every worker process of a run
 * shares it. It is built aside and renamed into place, so another process only ever sees a complete file.
 */
function templateFor(migrations: readonly Migration[]): string {
  const cached = templates.get(migrations);
  if (cached && existsSync(cached)) return cached;
  const file = join(templateDir(), `${createHash('sha256').update(JSON.stringify(migrations)).digest('hex')}.db`);
  if (!existsSync(file)) {
    const building = `${file}.${process.pid}-${threadId}`;
    const conn = openConnection(building);
    try {
      migrate(conn, migrations);
      // Leaves one self-contained file: copying or attaching it needs no WAL beside it.
      conn.db.exec('PRAGMA journal_mode = DELETE');
    } finally {
      conn.db.close();
    }
    renameSync(building, file);
  }
  templates.set(migrations, file);
  return file;
}

/** Rebuilds the schema and seeded rows of the database file `template` in the empty database `db`. */
function cloneInto(db: Conn['db'], template: string): void {
  db.prepare('ATTACH DATABASE ? AS template').run(template);
  const kinds = new Map(
    (db.prepare('PRAGMA template.table_list').all() as { name: string; type: string }[]).map((t) => [t.name, t.type]),
  );
  // Tables first and triggers last, so no trigger fires on a copied row.
  const objects = db.prepare(`SELECT type, name, sql FROM template.sqlite_schema WHERE sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'trigger' THEN 2 ELSE 1 END, rowid`).all() as { type: string; name: string; sql: string }[];
  db.exec('PRAGMA foreign_keys = OFF; BEGIN');
  for (const { type, name, sql } of objects) {
    // SQLite makes its own tables, and a virtual table's shadow tables, as their owners are created.
    if (name.startsWith('sqlite_') || kinds.get(name) === 'shadow') continue;
    db.exec(sql);
    if (type !== 'table' || kinds.get(name) !== 'table') continue;
    // Stored columns only: SQLite computes generated ones itself and refuses values for them.
    const columns = (db.prepare(`SELECT name FROM pragma_table_xinfo(?, 'template') WHERE hidden = 0`).all(name) as { name: string }[])
      .map((column) => `"${column.name}"`).join(', ');
    db.exec(`INSERT INTO main."${name}" (${columns}) SELECT ${columns} FROM template."${name}"`);
  }
  if (kinds.has('sqlite_sequence')) {
    db.exec('DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM template.sqlite_sequence');
  }
  db.exec('COMMIT; PRAGMA foreign_keys = ON; DETACH DATABASE template');
}

/**
 * Test-only shortcut for a brand-new database: a file copies a pre-migrated template, and `:memory:` is filled from it,
 * instead of replaying every migration. Returns null (so the caller opens normally) outside Vitest and for any file that
 * already exists, so upgrade and reopen tests still run real migrations. A custom `now` gets the same `applied_at`
 * sequence a real replay would have recorded.
 */
export function openFromTemplate(path: string, migrations: readonly Migration[], now: () => number): Conn | null {
  const memory = path === ':memory:';
  if (!enabled() || (!memory && (existsSync(path) || !existsSync(dirname(path))))) return null;
  const template = templateFor(migrations);
  if (!memory) copyFileSync(template, path);
  const conn = openConnection(path);
  try {
    if (memory) cloneInto(conn.db, template);
    if (now !== Date.now) {
      conn.transaction(() => {
        const update = conn.prepare('UPDATE schema_migrations SET applied_at = ? WHERE version = ?');
        for (const { version } of migrations) update.run(now(), version);
      });
    }
  } catch (error) {
    conn.db.close();
    throw error;
  }
  return conn;
}
