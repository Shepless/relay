import { openConnection } from '../core/connection';
import { openFromTemplate } from '../core/test-template';
import { PROJECT_MIGRATIONS } from '../migrations/project';
import { migrate } from '../migrations/runner';

/**
 * Opens a project's `project.db` at `path` and brings it up to the newest migration. The engine owns the connection:
 * it listens on `conn.onChange`, runs `conn.maintain()` when idle and closes `conn.db` on shutdown. A failed
 * migration closes the file before it throws.
 */
export function openProjectDatabase(path: string, now: () => number = Date.now): ReturnType<typeof openConnection> {
  const conn = openFromTemplate(path, PROJECT_MIGRATIONS, now) ?? openConnection(path);
  try {
    migrate(conn, PROJECT_MIGRATIONS, now);
  } catch (error) {
    conn.db.close();
    throw error;
  }
  return conn;
}
