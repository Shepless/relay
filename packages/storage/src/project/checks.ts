// The project's checks as `project_checks` keeps them: an ordered list of `{ cwd, command, name? }`, the only store of them.
import type { ProjectCheck } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';

/** Read through the primary key, so the order costs no sort. */
const READ = 'SELECT cwd, command, name FROM project_checks ORDER BY position';
const CLEAR = 'DELETE FROM project_checks';
const INSERT = 'INSERT INTO project_checks (position, cwd, command, name) VALUES (?, ?, ?, ?)';

/** The project's checks in the order they run; empty when it has none. */
export function readProjectChecks(conn: Pick<SqlConnection, 'prepare'>): ProjectCheck[] {
  const rows = conn.prepare(READ).all() as unknown as { cwd: string; command: string; name: string | null }[];
  return rows.map(({ cwd, command, name }) => ({ cwd, command, ...(name === null ? {} : { name }) }));
}

/**
 * Replaces all the project's checks with `checks`, in order (`[]` clears). The table's own constraints refuse a folder
 * that leaves the repository, an empty command and a repeated `(cwd, command)`, so an invalid list changes nothing.
 * Runs inside the caller's transaction (which `changed` requires), so the clear and the inserts stand or fall together.
 */
export function writeProjectChecks(conn: SqlConnection, checks: readonly ProjectCheck[]): void {
  conn.prepare(CLEAR).run();
  const insert = conn.prepare(INSERT);
  checks.forEach((check, position) => void insert.run(position, check.cwd, check.command, check.name ?? null));
  conn.changed('project_checks', 0);
}
