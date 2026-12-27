import type { WorkerCapabilities, WorkerId, WorkerRouting } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { groupBy } from '../group-by';
import type { SqlConnection } from '../migrations/runner';
import { writeOne } from './write';

const WORKERS = 'workers';
const LINKS = 'worker_projects';

/** A paired worker as it is read back: never its credential or that credential's hash. */
interface Worker {
  readonly id: WorkerId;
  readonly name: string;
  readonly status: 'offline' | 'online' | 'revoked';
  /** What it last reported; null until it first has. */
  readonly capabilities: WorkerCapabilities | null;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
  /** The projects it may work for. */
  readonly projectIds: string[];
}

type WorkerRow = Omit<Worker, 'capabilities' | 'projectIds'> & { capabilitiesJson: string | null };

// A credential is a long random token, not a password, so one unsalted SHA-256 is enough and can be looked up by index.
const hashOf = (credential: string): string => createHash('sha256').update(credential).digest('hex');

/**
 * The `workers` and `worker_projects` tables, and each project's routing columns. A credential goes in as text and is
 * hashed here, so no caller can store it. A revoked worker stays listed but loses its projects and never signs in again.
 */
export class Workers {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  create(worker: { id: WorkerId; name: string; credential: string }): void {
    writeOne(
      this.conn,
      WORKERS,
      worker.id,
      'INSERT INTO workers (id, name, credential_hash, created_at) VALUES (?, ?, ?, ?)',
      worker.id,
      worker.name,
      hashOf(worker.credential),
      this.now(),
    );
  }

  /** Every worker, oldest first, in two queries however many there are. */
  list(): Worker[] {
    const rows = this.conn
      .prepare(
        `SELECT id, name, status, capabilities_json AS capabilitiesJson, created_at AS createdAt, last_seen_at AS lastSeenAt
        FROM workers ORDER BY created_at, id`,
      )
      .all() as unknown as WorkerRow[];
    const links = this.conn.prepare('SELECT worker_id AS workerId, project_id AS projectId FROM worker_projects ORDER BY worker_id, project_id').all() as unknown as {
      workerId: string;
      projectId: string;
    }[];
    const byWorker = groupBy(links, (link) => link.workerId);
    return rows.map(({ capabilitiesJson, ...row }) => ({
      ...row,
      capabilities: capabilitiesJson === null ? null : (JSON.parse(capabilitiesJson) as WorkerCapabilities),
      projectIds: (byWorker.get(row.id) ?? []).map((link) => link.projectId),
    }));
  }

  /** Whether `credential` is this worker's and it has not been revoked. */
  authenticate(id: WorkerId, credential: string): boolean {
    return this.conn.prepare("SELECT 1 FROM workers WHERE credential_hash = ? AND id = ? AND status <> 'revoked'").get(hashOf(credential), id) !== undefined;
  }

  /** Records a connection or its end; false when there is no such worker or it is revoked. */
  setStatus(id: WorkerId, status: 'offline' | 'online'): boolean {
    return writeOne(this.conn, WORKERS, id, "UPDATE workers SET status = ?, last_seen_at = ? WHERE id = ? AND status <> 'revoked'", status, this.now(), id);
  }

  /** Stores what the worker probed; false when there is no such worker or it is revoked. */
  setCapabilities(id: WorkerId, capabilities: WorkerCapabilities): boolean {
    return writeOne(this.conn, WORKERS, id, "UPDATE workers SET capabilities_json = ? WHERE id = ? AND status <> 'revoked'", JSON.stringify(capabilities), id);
  }

  /** Lets the worker work for the project, or stops it. True when a link changed; a revoked worker gains none. */
  setAllowed(id: WorkerId, projectId: string, allowed: boolean): boolean {
    const sql = allowed
      ? "INSERT OR IGNORE INTO worker_projects (worker_id, project_id) SELECT id, ?1 FROM workers WHERE id = ?2 AND status <> 'revoked'"
      : 'DELETE FROM worker_projects WHERE project_id = ?1 AND worker_id = ?2';
    return writeOne(this.conn, LINKS, projectId, sql, projectId, id);
  }

  /** Where the project's work runs; undefined when there is no such project. */
  routing(projectId: string): WorkerRouting | undefined {
    const row = this.conn.prepare('SELECT remote_mode AS mode, remote_needs_json AS needsJson FROM projects WHERE id = ?').get(projectId) as
      | { mode: WorkerRouting['mode']; needsJson: string }
      | undefined;
    return row && { mode: row.mode, needs: JSON.parse(row.needsJson) as string[] };
  }

  /** Every project's routing, in one query. */
  routings(): (WorkerRouting & { projectId: string })[] {
    const rows = this.conn.prepare('SELECT id AS projectId, remote_mode AS mode, remote_needs_json AS needsJson FROM projects ORDER BY position, id').all() as unknown as {
      projectId: string;
      mode: WorkerRouting['mode'];
      needsJson: string;
    }[];
    return rows.map(({ needsJson, ...row }) => ({ ...row, needs: JSON.parse(needsJson) as string[] }));
  }

  /** True when the project exists. */
  setRouting(projectId: string, { mode, needs }: WorkerRouting): boolean {
    return writeOne(this.conn, 'projects', projectId, 'UPDATE projects SET remote_mode = ?, remote_needs_json = ? WHERE id = ?', mode, JSON.stringify(needs), projectId);
  }

  /** Ends the worker's access for good and drops its project links, together. False when there was nothing to revoke. */
  revoke(id: WorkerId): boolean {
    return this.withLinksAnnounced(id, "UPDATE workers SET status = 'revoked' WHERE id = ? AND status <> 'revoked'", () => {
      this.conn.prepare('DELETE FROM worker_projects WHERE worker_id = ?').run(id);
    });
  }

  /** Forgets the worker; its project links go with it. False when there was none. */
  remove(id: WorkerId): boolean {
    return this.withLinksAnnounced(id, 'DELETE FROM workers WHERE id = ?');
  }

  /** Runs `sql` on the worker and, if it changed it, `then`, announcing the worker and each project that was linked. */
  private withLinksAnnounced(id: WorkerId, sql: string, then?: () => void): boolean {
    return this.conn.transaction(() => {
      const links = this.conn.prepare('SELECT project_id AS projectId FROM worker_projects WHERE worker_id = ?').all(id) as unknown as { projectId: string }[];
      if (Number(this.conn.prepare(sql).run(id).changes) === 0) return false;
      then?.();
      this.conn.changed(WORKERS, id);
      for (const { projectId } of links) this.conn.changed(LINKS, projectId);
      return true;
    });
  }
}
