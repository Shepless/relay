import type { SqlConnection } from '../migrations/runner';

/** What a project's engine last said it needs a wake for: when its next schedule is due, and whether a failed preview fires a trigger. */
interface TriggerHint {
  readonly nextScheduleAt: number | null;
  readonly hasPreviewTrigger: boolean;
}

interface HintRow {
  readonly projectId: string;
  readonly nextScheduleAt: number | null;
  readonly hasPreviewTrigger: number;
}

/**
 * The sparse `trigger_wake_hints` table: a project with neither a schedule nor a preview trigger has no row. Not a view
 * of any screen, so its writes are not announced on the change bus.
 */
export class TriggerHints {
  constructor(private readonly conn: SqlConnection) {}

  /** Replaces what is held for `projectId`; a hint that needs nothing removes the row. */
  set(projectId: string, { nextScheduleAt, hasPreviewTrigger }: TriggerHint): void {
    if (nextScheduleAt === null && !hasPreviewTrigger) {
      this.conn.prepare('DELETE FROM trigger_wake_hints WHERE project_id = ?').run(projectId);
      return;
    }
    this.conn
      .prepare(`INSERT INTO trigger_wake_hints (project_id, next_schedule_at, has_preview_trigger) VALUES (?, ?, ?)
        ON CONFLICT (project_id) DO UPDATE SET next_schedule_at = excluded.next_schedule_at, has_preview_trigger = excluded.has_preview_trigger`)
      .run(projectId, nextScheduleAt, hasPreviewTrigger ? 1 : 0);
  }

  /** Every held hint, by project. */
  list(): Map<string, TriggerHint> {
    const rows = this.conn
      .prepare('SELECT project_id AS projectId, next_schedule_at AS nextScheduleAt, has_preview_trigger AS hasPreviewTrigger FROM trigger_wake_hints')
      .all() as unknown as HintRow[];
    return new Map(rows.map((row) => [row.projectId, { nextScheduleAt: row.nextScheduleAt, hasPreviewTrigger: row.hasPreviewTrigger === 1 }]));
  }

  /** The projects whose schedule is due at `now`, soonest first, found by the partial index. */
  due(now: number): string[] {
    const rows = this.conn
      .prepare('SELECT project_id AS projectId FROM trigger_wake_hints WHERE next_schedule_at IS NOT NULL AND next_schedule_at <= ? ORDER BY next_schedule_at')
      .all(now) as unknown as { projectId: string }[];
    return rows.map((row) => row.projectId);
  }
}
