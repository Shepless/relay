import { machineLabels, workerIgnoredTools, type WorkerCapabilities, type WorkerRunnableAiTool, type WorkerId } from '@relay-v3/contract';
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
  /** What the owner says it has. */
  readonly labels: string[];
  /** AI tools the owner leaves signed out on it. */
  readonly ignoredTools: WorkerRunnableAiTool[];
  /** What it last reported; null until it first has. */
  readonly capabilities: WorkerCapabilities | null;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
}

type WorkerRow = Omit<Worker, 'capabilities' | 'paused' | 'labels' | 'ignoredTools'> & {
  capabilitiesJson: string | null; paused: number; labelsJson: string; ignoredToolsJson: string;
};

// A credential is a long random token, not a password, so one unsalted SHA-256 is enough and can be looked up by index.
const hashOf = (credential: string): string => createHash('sha256').update(credential).digest('hex');

/**
 * The `workers` table, and this computer's labels beside it. A credential goes in as text and is hashed here, so no caller can store it. A revoked worker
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
        `SELECT id, name, status, paused, labels_json AS labelsJson, ignored_tools_json AS ignoredToolsJson, capabilities_json AS capabilitiesJson, created_at AS createdAt, last_seen_at AS lastSeenAt
        FROM workers ORDER BY created_at, id`,
      )
      .all() as unknown as WorkerRow[];
    return rows.map(({ capabilitiesJson, labelsJson, ignoredToolsJson, paused, ...row }) => ({
      ...row,
      paused: paused === 1,
      labels: JSON.parse(labelsJson) as string[],
      ignoredTools: JSON.parse(ignoredToolsJson) as WorkerRunnableAiTool[],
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

  /** Replaces the worker's labels; false when there is no such worker or it is revoked. */
  setLabels(id: WorkerId, labels: readonly string[]): boolean {
    return writeOne(this.conn, WORKERS, id, "UPDATE workers SET labels_json = ? WHERE id = ? AND status <> 'revoked'", JSON.stringify(machineLabels.parse(labels)), id);
  }

  /** This computer's labels: it has no worker row. */
  localLabels(): string[] {
    const row = this.conn.prepare('SELECT local_labels_json AS json FROM settings WHERE id = 1').get();
    return JSON.parse(row!['json'] as string) as string[];
  }

  setLocalLabels(labels: readonly string[]): void {
    writeOne(this.conn, WORKERS, 'local', 'UPDATE settings SET local_labels_json = ? WHERE id = 1', JSON.stringify(machineLabels.parse(labels)));
  }

  /** Replaces the AI tools left signed out on the worker; false when there is no such worker or it is revoked. */
  setIgnoredTools(id: WorkerId, tools: readonly WorkerRunnableAiTool[]): boolean {
    return writeOne(this.conn, WORKERS, id, "UPDATE workers SET ignored_tools_json = ? WHERE id = ? AND status <> 'revoked'", JSON.stringify(workerIgnoredTools.parse(tools)), id);
  }

  /** The AI tools left signed out on this computer: it has no worker row. */
  localIgnoredTools(): WorkerRunnableAiTool[] {
    const row = this.conn.prepare('SELECT local_ignored_tools_json AS json FROM settings WHERE id = 1').get();
    return JSON.parse(row!['json'] as string) as WorkerRunnableAiTool[];
  }

  setLocalIgnoredTools(tools: readonly WorkerRunnableAiTool[]): void {
    writeOne(this.conn, WORKERS, 'local', 'UPDATE settings SET local_ignored_tools_json = ? WHERE id = 1', JSON.stringify(workerIgnoredTools.parse(tools)));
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
