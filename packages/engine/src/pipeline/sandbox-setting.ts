import type { SqlConnection } from '@relay-v3/storage';
import type { ViewSource } from '../views/hub';

const SANDBOX_KEY = 'jobs:sandbox';
const READ_SANDBOX = 'SELECT value FROM standing_consents WHERE key = ?';
const WRITE_SANDBOX = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, 'Run jobs in a safety box', ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

/** Whether the project's delivery jobs run in a safety box; off until the owner chooses (no row means off, so no migration). */
export function readSandbox(conn: SqlConnection): boolean {
  const row = conn.prepare(READ_SANDBOX).get(SANDBOX_KEY) as { value: string } | undefined;
  return row !== undefined && (JSON.parse(row.value) as { enabled?: boolean }).enabled === true;
}

export function setSandbox(conn: SqlConnection, enabled: boolean, at: number = Date.now()): void {
  conn.transaction(() => {
    conn.prepare(WRITE_SANDBOX).run(SANDBOX_KEY, JSON.stringify({ enabled }), at);
    conn.changed('standing_consents', SANDBOX_KEY);
  });
}

/** The `sandbox` view: the switch as saved, re-read only when the setting's own row changes. */
export function sandboxSource(conn: SqlConnection): ViewSource<{ enabled: boolean }> {
  return {
    tables: new Set(['standing_consents']),
    load: () => ({ enabled: readSandbox(conn) }),
    update: (current, changes) => {
      if (changes.get('standing_consents')?.has(SANDBOX_KEY) !== true) return current;
      const enabled = readSandbox(conn);
      return enabled === current.enabled ? current : { enabled };
    },
  };
}
