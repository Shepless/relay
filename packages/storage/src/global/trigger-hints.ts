import { randomInt } from 'node:crypto';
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

const PAGE_SIZE = 32;

// Deleting an empty hint must not recycle a previous child's generation.
const newGeneration = () => randomInt(1, 2 ** 48);

interface DueHint {
  readonly projectId: string;
  readonly due: number;
  readonly id: number;
  readonly generation: number | null;
}

/** Sparse wake schedules and recovery markers. These writes do not invalidate screen views. */
export class TriggerHints {
  constructor(private readonly conn: SqlConnection) {}

  /** Keep an earlier due time and the preview subscription even if the child dies before its first report. */
  starting(projectId: string, now: number): number {
    const generation = newGeneration();
    this.conn.prepare(`INSERT INTO trigger_wake_hints (project_id, next_schedule_at, child_generation, unclean_since)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (project_id) DO UPDATE SET
        next_schedule_at = min(coalesce(next_schedule_at, excluded.next_schedule_at), excluded.next_schedule_at),
        child_generation = excluded.child_generation, unclean_since = excluded.unclean_since`)
      .run(projectId, now, generation, now);
    return generation;
  }

  /** A previous wake on the page may have let this project drain. Revalidate in the marker write. */
  claim({ projectId, due, generation }: DueHint, now: number): number | undefined {
    const child = newGeneration();
    const result = this.conn.prepare(`UPDATE trigger_wake_hints SET child_generation = ?, unclean_since = ?
      WHERE project_id = ? AND next_schedule_at = ? AND child_generation IS ?`)
      .run(child, now, projectId, due, generation);
    return result.changes ? child : undefined;
  }

  /** Only a matching drain can replace an unclean marker, including with an empty schedule. */
  drained(projectId: string, generation: number, { nextScheduleAt, hasPreviewTrigger }: TriggerHint): void {
    if (nextScheduleAt === null && !hasPreviewTrigger) {
      this.conn.prepare('DELETE FROM trigger_wake_hints WHERE project_id = ? AND child_generation = ?').run(projectId, generation);
      return;
    }
    this.conn.prepare(`UPDATE trigger_wake_hints SET next_schedule_at = ?, has_preview_trigger = ?,
      child_generation = NULL, unclean_since = NULL WHERE project_id = ? AND child_generation = ?`)
      .run(nextScheduleAt, Number(hasPreviewTrigger), projectId, generation);
  }

  /** Intermediate reports may change the preview subscription but never acknowledge a wake. */
  set(projectId: string, { nextScheduleAt, hasPreviewTrigger }: TriggerHint): void {
    if (nextScheduleAt === null && !hasPreviewTrigger) {
      this.conn.transaction(() => {
        this.conn.prepare('DELETE FROM trigger_wake_hints WHERE project_id = ? AND child_generation IS NULL').run(projectId);
        this.conn.prepare('UPDATE trigger_wake_hints SET has_preview_trigger = 0 WHERE project_id = ?').run(projectId);
      });
      return;
    }
    this.conn.prepare(`INSERT INTO trigger_wake_hints (project_id, next_schedule_at, has_preview_trigger) VALUES (?, ?, ?)
      ON CONFLICT (project_id) DO UPDATE SET has_preview_trigger = excluded.has_preview_trigger,
        next_schedule_at = CASE WHEN child_generation IS NULL THEN excluded.next_schedule_at ELSE next_schedule_at END`)
      .run(projectId, nextScheduleAt, Number(hasPreviewTrigger));
  }

  get(projectId: string): (TriggerHint & { generation: number | null }) | undefined {
    const row = this.conn.prepare(`SELECT next_schedule_at AS nextScheduleAt, has_preview_trigger AS hasPreviewTrigger,
      child_generation AS generation FROM trigger_wake_hints WHERE project_id = ?`).get(projectId);
    if (!row) return undefined;
    return { nextScheduleAt: row.nextScheduleAt as number | null, hasPreviewTrigger: row.hasPreviewTrigger === 1,
      generation: row.generation as number | null };
  }

  /** Every held hint, by project. */
  list(): Map<string, TriggerHint> {
    const rows = this.conn
      .prepare('SELECT project_id AS projectId, next_schedule_at AS nextScheduleAt, has_preview_trigger AS hasPreviewTrigger FROM trigger_wake_hints')
      .all() as unknown as HintRow[];
    return new Map(rows.map((row) => [row.projectId, { nextScheduleAt: row.nextScheduleAt, hasPreviewTrigger: row.hasPreviewTrigger === 1 }]));
  }

  /** The due index already orders ties by rowid. Page before filtering live children so a busy prefix stays bounded. */
  page(now: number, after?: DueHint): { rows: DueHint[]; next: DueHint | undefined } {
    const rows = this.conn.prepare(`SELECT project_id AS projectId, next_schedule_at AS due, rowid AS id, child_generation AS generation
      FROM trigger_wake_hints WHERE next_schedule_at <= ? AND (next_schedule_at, rowid) > (?, ?)
      ORDER BY next_schedule_at, rowid LIMIT ?`).all(now, after?.due ?? -1, after?.id ?? 0, PAGE_SIZE + 1) as unknown as DueHint[];
    const more = rows.length > PAGE_SIZE;
    if (more) rows.pop();
    return { rows, next: more ? rows.at(-1) : undefined };
  }

  due(now: number): string[] {
    return this.page(now).rows.map((row) => row.projectId);
  }
}
