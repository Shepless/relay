import type { DatabaseSync } from 'node:sqlite';

/** Throws unless `db` passes `PRAGMA integrity_check` and `PRAGMA foreign_key_check` finds no row: a migrated store is whole. */
export function assertIntegrity(db: DatabaseSync, label: string): void {
  const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(row['integrity_check']));
  if (integrity.join() !== 'ok') throw new Error(`${label} failed integrity_check: ${integrity.join('; ')}`);
  const orphans = db.prepare('PRAGMA foreign_key_check').all();
  if (orphans.length > 0) throw new Error(`${label} has ${orphans.length} foreign key violations, first in ${String(orphans[0]?.['table'])}`);
}
