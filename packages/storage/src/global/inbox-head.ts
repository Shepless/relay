import type { SqlConnection } from '../migrations/runner';

/** The most rows one project's head keeps. */
const INBOX_HEAD_CAP = 50;

/** The buckets, most important first: a full head drops from the end of this list. */
const BUCKETS = ['needs_you', 'ready_to_land', 'activity'] as const;

interface InboxHeadItem {
  readonly kind: string;
  readonly entityId: string;
  readonly bucket: (typeof BUCKETS)[number];
  readonly occurrence: string;
  readonly occurredAt: number;
  readonly title: string;
  readonly subtitle: string;
  readonly readAt: number | null;
  readonly snoozedUntil: number | null;
  readonly metaJson: string | null;
}

/** The engine's own totals, which may count more than the rows the head keeps. */
interface InboxHeadCounts {
  readonly needs: number;
  readonly ready: number;
  readonly unread: number;
}

interface InboxHead {
  readonly projectId: string;
  /** When the engine last replaced this head; null if it never has. */
  readonly syncedAt: number | null;
  readonly stale: boolean;
  readonly counts: InboxHeadCounts;
  /** Newest first, without the rows still snoozed. */
  readonly items: InboxHeadItem[];
}

type ItemRow = InboxHeadItem & { readonly projectId: string };

type MetaRow = InboxHeadCounts & { readonly projectId: string; readonly syncedAt: number | null; readonly stale: number };

const byImportance = (a: InboxHeadItem, b: InboxHeadItem): number =>
  BUCKETS.indexOf(a.bucket) - BUCKETS.indexOf(b.bucket) || b.occurredAt - a.occurredAt;

/** The `inbox_head` and `inbox_head_meta` tables. Removing a project cascades to both. */
export class InboxHeadStore {
  constructor(private readonly conn: SqlConnection) {}

  /**
   * Swaps the project's whole head for `items` in one transaction and marks it fresh. Over the cap, the least important
   * and then oldest rows are left out, snoozed or not. False, storing nothing, when the project does not exist.
   */
  replace(projectId: string, items: readonly InboxHeadItem[], counts: InboxHeadCounts, syncedAt: number): boolean {
    return this.conn.transaction(() => {
      // The meta upsert goes first: it selects from `projects`, so a removed project writes nothing.
      const known = this.conn
        .prepare(`INSERT INTO inbox_head_meta (project_id, synced_at, stale, needs_count, ready_count, unread_count)
          SELECT id, ?, 0, ?, ?, ? FROM projects WHERE id = ?
          ON CONFLICT (project_id) DO UPDATE SET synced_at = excluded.synced_at, stale = 0,
            needs_count = excluded.needs_count, ready_count = excluded.ready_count, unread_count = excluded.unread_count`)
        .run(syncedAt, counts.needs, counts.ready, counts.unread, projectId);
      if (Number(known.changes) === 0) return false;
      this.conn.prepare('DELETE FROM inbox_head WHERE project_id = ?').run(projectId);
      const insert = this.conn.prepare(`INSERT INTO inbox_head
        (project_id, kind, entity_id, bucket, occurrence, occurred_at, title, subtitle, read_at, snoozed_until, meta_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const item of items.toSorted(byImportance).slice(0, INBOX_HEAD_CAP)) {
        insert.run(
          projectId,
          item.kind,
          item.entityId,
          item.bucket,
          item.occurrence,
          item.occurredAt,
          item.title,
          item.subtitle,
          item.readAt,
          item.snoozedUntil,
          item.metaJson,
        );
      }
      this.conn.changed('inbox_head', projectId);
      return true;
    });
  }

  /** Marks the project's head as possibly out of date (its engine died), keeping its rows; a no-op for an unknown project. */
  markStale(projectId: string): void {
    this.conn.transaction(() => {
      const marked = this.conn
        .prepare(`INSERT INTO inbox_head_meta (project_id, stale) SELECT id, 1 FROM projects WHERE id = ?
          ON CONFLICT (project_id) DO UPDATE SET stale = 1 WHERE stale = 0`)
        .run(projectId);
      if (Number(marked.changes) > 0) this.conn.changed('inbox_head', projectId);
    });
  }

  /** The head of every project that has reported or been marked stale, with the rows visible at `now`. */
  listAll(now: number): InboxHead[] {
    const metas = this.conn
      .prepare(`SELECT project_id AS projectId, synced_at AS syncedAt, stale, needs_count AS needs, ready_count AS ready,
        unread_count AS unread FROM inbox_head_meta`)
      .all() as unknown as MetaRow[];
    const rows = this.conn
      .prepare(`SELECT project_id AS projectId, kind, entity_id AS entityId, bucket, occurrence, occurred_at AS occurredAt,
        title, subtitle, read_at AS readAt, snoozed_until AS snoozedUntil, meta_json AS metaJson
        FROM inbox_head WHERE snoozed_until IS NULL OR snoozed_until <= ? ORDER BY project_id, occurred_at DESC`)
      .all(now) as unknown as ItemRow[];
    const items = new Map<string, InboxHeadItem[]>(metas.map((meta) => [meta.projectId, []]));
    for (const { projectId, ...item } of rows) items.get(projectId)?.push(item);
    return metas.map(({ projectId, syncedAt, stale, needs, ready, unread }) => ({
      projectId,
      syncedAt,
      stale: stale === 1,
      counts: { needs, ready, unread },
      items: items.get(projectId) ?? [],
    }));
  }

  /** The soonest wake time later than `after`, for the host's one timer; null when nothing is waiting. */
  earliestSnooze(after: number): number | null {
    const row = this.conn
      .prepare('SELECT MIN(snoozed_until) AS at FROM inbox_head WHERE snoozed_until IS NOT NULL AND snoozed_until > ?')
      .get(after) as { at: number | null };
    return row.at;
  }
}
