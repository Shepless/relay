import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

/** Opens a new in-memory database holding a copy of the database file `template`. */
function openMemoryCopy(template: string): Conn {
  // A named in-memory database, which SQLite drops with its last connection. The name is unique, so nothing else opens it.
  // Not `vfs=memdb`: that connection's own `VACUUM INTO` a file would write to memory too.
  const copy = `file:${randomUUID()}?mode=memory&cache=shared`;
  const keep = new DatabaseSync(copy);
  try {
    const source = new DatabaseSync(template, { readOnly: true });
    try {
      source.prepare('VACUUM INTO ?').run(copy);
    } finally {
      source.close();
    }
    return openConnection(copy);
  } finally {
    keep.close();
  }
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
  const conn = memory ? openMemoryCopy(template) : openConnection(path);
  try {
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
