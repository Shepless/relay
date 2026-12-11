// Read-only access to a v2 home (`~/.relay/`): its JSON files and its `relay.db` stores. Nothing here
// opens a v2 file for writing; a store is attached with SQLite's `mode=ro`, so a stray write fails instead of landing.
import { existsSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

/** The parsed JSON file at `path`, or `fallback` when there is none. */
export function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : fallback;
}

/** Attaches the v2 store at `path` to `db` as schema `alias`, read-only. */
export function attachReadOnly(db: DatabaseSync, path: string, alias: string): void {
  db.prepare(`ATTACH DATABASE ? AS ${alias}`).run(`${pathToFileURL(path).href}?mode=ro`);
}

/** The names of the tables in the attached schema `alias`. */
export function tablesOf(db: DatabaseSync, alias: string): Set<string> {
  const rows = db.prepare(`SELECT name FROM ${alias}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all();
  return new Set(rows.map((row) => String(row['name'])));
}
