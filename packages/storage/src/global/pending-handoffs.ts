import type { EngineToServer, ServerToEngine } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';

type Failures = Extract<ServerToEngine, { type: 'handoff.previews' }>['failures'];
type Pull = Omit<Extract<ServerToEngine, { type: 'handoff.pull' }>, 'type'>;
type PullAck = Extract<EngineToServer, { type: 'handoff.pullAck' }>;

const PAGE_SIZE = 32;
// Only the head participates in scheduling. Appending a failure must never bypass a backed-off prefix.
const PARKED = Number.MAX_SAFE_INTEGER;
const RETRY_MS = 30_000;
const PENDING_RETRY_MS = 120_000;

export class PendingHandoffs {
  constructor(private readonly conn: SqlConnection, private readonly now: () => number) {}

  /** Called inside the preview transition transaction. The returned occurrence also identifies the Inbox item. */
  enqueuePreview(projectId: string, occurredAt: number, detail: string): number {
    const row = this.conn.prepare(`INSERT INTO pending_handoffs (project_id, occurred_at, detail, due_at)
      VALUES (?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM pending_handoffs WHERE project_id = ?) THEN ? ELSE ? END)`)
      .run(projectId, occurredAt, detail, projectId, PARKED, this.now());
    return Number(row.lastInsertRowid);
  }

  /** Reserve a contiguous page before IPC. A crash or missing ACK leaves the head eligible for replay. */
  claimPreviews(): { projectId: string; failures: Failures; attempt: number } | undefined {
    const now = this.now();
    return this.conn.transaction(() => {
      const head = this.conn.prepare(`SELECT project_id AS projectId, sequence, attempts FROM pending_handoffs
        WHERE due_at <= ? ORDER BY due_at, project_id, sequence LIMIT 1`).get(now) as
        { projectId: string; sequence: number; attempts: number } | undefined;
      if (!head) return undefined;
      const delay = Math.min(300_000, RETRY_MS * 2 ** Math.min(head.attempts, 4));
      const failures = this.conn.prepare(`UPDATE pending_handoffs SET attempts = attempts + 1,
        due_at = CASE WHEN sequence = ? THEN ? ELSE due_at END
        WHERE sequence IN (SELECT sequence FROM pending_handoffs WHERE project_id = ? ORDER BY sequence LIMIT ?)
        RETURNING sequence, occurred_at AS occurredAt, detail`)
        .all(head.sequence, now + delay, head.projectId, PAGE_SIZE) as unknown as Failures[number][];
      // SQLite does not guarantee RETURNING order.
      failures.sort((a, b) => a.sequence - b.sequence);
      return { projectId: head.projectId, failures, attempt: head.attempts + 1 };
    });
  }

  acknowledgePreviews(projectId: string, through: number): boolean {
    return this.conn.transaction(() => {
      const deleted = this.conn.prepare(`DELETE FROM pending_handoffs WHERE project_id = ? AND sequence <= ?
        AND EXISTS (SELECT 1 FROM pending_handoffs WHERE project_id = ? AND sequence = ? AND attempts > 0)`)
        .run(projectId, through, projectId, through);
      if (!deleted.changes) return false;
      this.conn.prepare(`UPDATE pending_handoffs SET due_at = ? WHERE sequence = (
        SELECT sequence FROM pending_handoffs WHERE project_id = ? ORDER BY sequence LIMIT 1)`).run(this.now(), projectId);
      return true;
    });
  }

  /** Called in the verified terminal observation's transaction, never by a webhook. */
  enqueuePull(projectId: string, repo: string, prNumber: number): void {
    this.conn.prepare(`UPDATE github_pulls SET sync_generation = sync_generation + 1, sync_due_at = ?
      WHERE project_id = ? AND repo = ? AND pr_number = ? AND pr_kind IS NOT NULL`).run(this.now(), projectId, repo, prNumber);
  }

  /** Reserve each pull independently without touching the GitHub watcher's failure count. */
  claimPulls(): (Pull & { projectId: string })[] {
    const now = this.now();
    return this.conn.prepare(`UPDATE github_pulls SET sync_due_at = ? WHERE rowid IN (
      SELECT rowid FROM github_pulls WHERE sync_due_at <= ? ORDER BY sync_due_at, project_id, pr_number LIMIT ?)
      RETURNING project_id AS projectId, repo, pr_number AS prNumber, sync_generation AS generation`)
      .all(now + RETRY_MS, now, PAGE_SIZE) as unknown as (Pull & { projectId: string })[];
  }

  /** A verified but unfinished reconciliation backs off longer than a dropped frame. Ignore late replies. */
  acknowledgePull(projectId: string, ack: PullAck): boolean {
    const retryAt = ack.outcome === 'pending' ? this.now() + PENDING_RETRY_MS : null;
    return Boolean(this.conn.prepare(`UPDATE github_pulls SET sync_due_at = ?
      WHERE project_id = ? AND repo = ? AND pr_number = ? AND sync_generation = ? AND sync_due_at IS NOT NULL`)
      .run(retryAt, projectId, ack.repo, ack.prNumber, ack.generation).changes);
  }
}
