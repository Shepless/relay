import type { WorkerCapabilities, WorkerId } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import type { SqlConnection } from '../migrations/runner';
import { writeOne } from './write';

const WORKERS = 'workers';
const LINKS = 'worker_projects';

/** A paired worker as it is read back: never its credential or that credential's hash. */
interface Worker {
  readonly id: WorkerId;
  readonly name: string;
  readonly status: 'offline' | 'online' | 'revoked';
  /** Takes no new jobs until resumed; whatever it is running finishes. */
  readonly paused: boolean;
  /** What it last reported; null until it first has. */
  readonly capabilities: WorkerCapabilities | null;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
}

type WorkerRow = Omit<Worker, 'capabilities' | 'paused'> & { capabilitiesJson: string | null; paused: number };

// A credential is a long random token, not a password, so one unsalted SHA-256 is enough and can be looked up by index.
const hashOf = (credential: string): string => createHash('sha256').update(credential).digest('hex');

/**
 * The `workers` table. A credential goes in as text and is hashed here, so no caller can store it. A revoked worker
 * stays listed and never signs in again. Every worker serves every project; legacy `worker_projects` rows are only cleaned up.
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

  /** Every worker, oldest first, in one query however many there are. */
  list(): Worker[] {
    const rows = this.conn
      .prepare(
        `SELECT id, name, status, paused, capabilities_json AS capabilitiesJson, created_at AS createdAt, last_seen_at AS lastSeenAt
        FROM workers ORDER BY created_at, id`,
      )
      .all() as unknown as WorkerRow[];
    return rows.map(({ capabilitiesJson, paused, ...row }) => ({
      ...row,
      paused: paused === 1,
      capabilities: capabilitiesJson === null ? null : (JSON.parse(capabilitiesJson) as WorkerCapabilities),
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

  /** Pauses or resumes the worker; false when there is no such worker or it is revoked. */
  setPaused(id: WorkerId, paused: boolean): boolean {
    return writeOne(this.conn, WORKERS, id, "UPDATE workers SET paused = ? WHERE id = ? AND status <> 'revoked'", paused ? 1 : 0, id);
  }

  /** Stores what the worker probed; false when there is no such worker or it is revoked. */
  setCapabilities(id: WorkerId, capabilities: WorkerCapabilities): boolean {
    return writeOne(this.conn, WORKERS, id, "UPDATE workers SET capabilities_json = ? WHERE id = ? AND status <> 'revoked'", JSON.stringify(capabilities), id);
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
