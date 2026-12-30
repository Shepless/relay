// A project's setup as `project_settings` keeps it (one row, primary key): machine setup, workspace setup, local files,
// and whether the old repository recipe has been imported.
import type { MachineSetup, SetupConfig } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';

type Reader = Pick<SqlConnection, 'prepare'>;

const READ = 'SELECT machine_setup_json AS machine, workspace_setup_command AS command, local_files_json AS files FROM project_settings WHERE id = 1';

export function readSetup(conn: Reader): SetupConfig {
  const row = conn.prepare(READ).get() as { machine: string | null; command: string | null; files: string };
  return { machine: row.machine === null ? null : (JSON.parse(row.machine) as MachineSetup), workspaceCommand: row.command, localFiles: JSON.parse(row.files) as string[] };
}

/**
 * Changes only the fields given (`null` clears machine or workspace setup; clearing machine drops its paths and systems
 * with it). Inside the caller's transaction. Values are validated by the contract before they get here.
 */
export function writeSetup(conn: SqlConnection, changes: Partial<SetupConfig>): void {
  const given = <K extends keyof SetupConfig>(key: K): boolean => changes[key] !== undefined;
  conn.prepare(`UPDATE project_settings SET
      machine_setup_json = CASE WHEN ? THEN ? ELSE machine_setup_json END,
      workspace_setup_command = CASE WHEN ? THEN ? ELSE workspace_setup_command END,
      local_files_json = CASE WHEN ? THEN ? ELSE local_files_json END
    WHERE id = 1`).run(
    given('machine') ? 1 : 0, changes.machine ? JSON.stringify(changes.machine) : null,
    given('workspaceCommand') ? 1 : 0, changes.workspaceCommand ?? null,
    given('localFiles') ? 1 : 0, JSON.stringify(changes.localFiles ?? []),
  );
  conn.changed('project_settings', 1);
}

/** Whether the repository's old setup recipe is still waiting to be imported. */
export function readLegacySetupState(conn: Reader): 'pending' | 'imported' {
  return (conn.prepare('SELECT legacy_setup AS state FROM project_settings WHERE id = 1').get() as { state: 'pending' | 'imported' }).state;
}

export function markLegacySetupImported(conn: SqlConnection): void {
  conn.prepare("UPDATE project_settings SET legacy_setup = 'imported' WHERE id = 1").run();
  conn.changed('project_settings', 1);
}
