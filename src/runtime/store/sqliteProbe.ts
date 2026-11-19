/**
 * Phase 0 throwaway (brief, sections 4 and 14): proves that `node:sqlite` can open a database in
 * WAL mode with a `user_version` wherever this code runs. Replaced by the real store in phase 1.
 */
export interface SqliteProbeResult {
  nodeVersion: string;
  sqliteVersion: string;
  journalMode: string;
  userVersion: number;
  rowsRead: number;
}

export function probeSqlite(file: string): SqliteProbeResult {
  // Loaded here, not at the top of the module: a host without node:sqlite must fail in this call,
  // where the caller can report it, and not while the extension is loading.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    const mode = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string };
    db.exec('PRAGMA user_version = 1');
    db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
    db.exec('DELETE FROM probe');
    const insert = db.prepare('INSERT INTO probe (note) VALUES (?)');
    insert.run('first');
    insert.run('second');
    const rows = db.prepare('SELECT id, note FROM probe ORDER BY id').all();
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    const sqlite = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    return {
      nodeVersion: process.versions.node,
      sqliteVersion: sqlite.v,
      journalMode: mode.journal_mode,
      userVersion: version.user_version,
      rowsRead: rows.length,
    };
  } finally {
    db.close();
  }
}
