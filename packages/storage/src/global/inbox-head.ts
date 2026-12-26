import { compareInboxItems, INBOX_HEAD_CAP, INBOX_HEAD_HIGH_CAP, type InboxItem, type InboxPriority } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';

type Bucket = NonNullable<InboxItem['bucket']>;

/** The priority of an item an engine reported without one; migration 040 maps the rows stored before it the same way. */
const BUCKET_PRIORITY: Readonly<Record<Bucket, InboxPriority>> = { needs_you: 'high', ready_to_land: 'normal', activity: 'low' };

/** What a card shows and allows, stored together: nothing queries inside it. */
type Capabilities = Pick<InboxItem, 'badge' | 'canDismiss' | 'canSnooze' | 'actions' | 'alertKey' | 'attachment'>;

interface InboxHeadItem extends Capabilities {
  readonly kind: string;
  readonly entityId: string;
  readonly bucket: Bucket;
  /** Left out, it follows the bucket; a stored row always has one. */
  readonly priority?: InboxPriority | undefined;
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
  /** Every unsnoozed High item, exactly; absent until the engine reports it. */
  readonly high?: number | undefined;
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

type ItemRow = Omit<InboxHeadItem, keyof Capabilities> & { readonly projectId: string; readonly capabilityJson: string | null };

type MetaRow = Omit<InboxHeadCounts, 'high'> & { readonly high: number | null; readonly projectId: string; readonly syncedAt: number | null; readonly stale: number };

type Ranked = InboxHeadItem & { readonly priority: InboxPriority };

const ITEM_COLUMNS = `project_id AS projectId, kind, entity_id AS entityId, bucket, priority, occurrence, occurred_at AS occurredAt,
  title, subtitle, read_at AS readAt, snoozed_until AS snoozedUntil, meta_json AS metaJson, capability_json AS capabilityJson`;

/** A stored row as written: its capabilities unpacked beside its columns. */
function storedItem({ projectId, capabilityJson: json, ...item }: ItemRow): Ranked & { readonly projectId: string } {
  const row = { ...item, projectId } as Ranked & { readonly projectId: string };
  return json === null ? row : { ...row, ...(JSON.parse(json) as Capabilities) };
}

/** Every High item up to its own cap, and beside them the most important of the rest; snoozed or not. */
function kept(items: readonly InboxHeadItem[]): Ranked[] {
  const ranked = items.map((item): Ranked => ({ ...item, priority: item.priority ?? BUCKET_PRIORITY[item.bucket] })).sort(compareInboxItems);
  const high = ranked.filter((item) => item.priority === 'high');
  return [...high.slice(0, INBOX_HEAD_HIGH_CAP), ...ranked.slice(high.length, high.length + INBOX_HEAD_CAP)];
}

const capabilityJson = ({ badge, canDismiss, canSnooze, actions, alertKey, attachment }: Capabilities): string | null => {
  const json = JSON.stringify({ badge, canDismiss, canSnooze, actions, alertKey, attachment });
  return json === '{}' ? null : json;
};

/** The `inbox_head` and `inbox_head_meta` tables. Removing a project cascades to both. */
export class InboxHeadStore {
  constructor(private readonly conn: SqlConnection) {}

  /**
   * Swaps the project's whole head for `items` in one transaction and marks it fresh. Every High item stays up to
   * {@link INBOX_HEAD_HIGH_CAP}; of the rest, the {@link INBOX_HEAD_CAP} most important and newest. False, storing
   * nothing, when the project does not exist.
   */
  replace(projectId: string, items: readonly InboxHeadItem[], counts: InboxHeadCounts, syncedAt: number): boolean {
    return this.conn.transaction(() => {
      // The meta upsert goes first: it selects from `projects`, so a removed project writes nothing.
      const known = this.conn
        .prepare(`INSERT INTO inbox_head_meta (project_id, synced_at, stale, needs_count, ready_count, unread_count, high_count)
          SELECT id, ?, 0, ?, ?, ?, ? FROM projects WHERE id = ?
          ON CONFLICT (project_id) DO UPDATE SET synced_at = excluded.synced_at, stale = 0,
            needs_count = excluded.needs_count, ready_count = excluded.ready_count, unread_count = excluded.unread_count,
            high_count = excluded.high_count`)
        .run(syncedAt, counts.needs, counts.ready, counts.unread, counts.high ?? null, projectId);
      if (Number(known.changes) === 0) return false;
      this.conn.prepare('DELETE FROM inbox_head WHERE project_id = ?').run(projectId);
      const insert = this.conn.prepare(`INSERT INTO inbox_head
        (project_id, kind, entity_id, bucket, priority, occurrence, occurred_at, title, subtitle, read_at, snoozed_until, meta_json, capability_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const item of kept(items)) {
        insert.run(
          projectId,
          item.kind,
          item.entityId,
          item.bucket,
          item.priority,
          item.occurrence,
          item.occurredAt,
          item.title,
          item.subtitle,
          item.readAt,
          item.snoozedUntil,
          item.metaJson,
          capabilityJson(item),
        );
      }
      this.conn.changed('inbox_head', projectId);
      return true;
    });
  }

  /**
   * Every row of the project's stored head, snoozed ones too, as alerting compares it with the head replacing it.
   * `synced` is false until an engine has reported one.
   */
  itemsOf(projectId: string): { readonly synced: boolean; readonly items: Ranked[] } {
    const meta = this.conn.prepare('SELECT synced_at AS syncedAt FROM inbox_head_meta WHERE project_id = ?').get(projectId) as { syncedAt: number | null } | undefined;
    const rows = this.conn.prepare(`SELECT ${ITEM_COLUMNS} FROM inbox_head WHERE project_id = ?`).all(projectId) as unknown as ItemRow[];
    return { synced: meta !== undefined && meta.syncedAt !== null, items: rows.map((row) => storedItem(row)) };
  }

  /** Every project's snoozed rows that have come due at `now` and no engine has reported since. */
  dueItems(now: number): (Ranked & { readonly projectId: string })[] {
    const rows = this.conn
      .prepare(`SELECT ${ITEM_COLUMNS} FROM inbox_head WHERE snoozed_until IS NOT NULL AND snoozed_until <= ?`)
      .all(now) as unknown as ItemRow[];
    return rows.map(storedItem);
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
        unread_count AS unread, high_count AS high FROM inbox_head_meta`)
      .all() as unknown as MetaRow[];
    const rows = this.conn
      .prepare(`SELECT ${ITEM_COLUMNS}
        FROM inbox_head WHERE snoozed_until IS NULL OR snoozed_until <= ? ORDER BY project_id, occurred_at DESC`)
      .all(now) as unknown as ItemRow[];
    const items = new Map<string, InboxHeadItem[]>(metas.map((meta) => [meta.projectId, []]));
    for (const row of rows) {
      const { projectId, ...item } = storedItem(row);
      items.get(projectId)?.push(item);
    }
    return metas.map(({ projectId, syncedAt, stale, needs, ready, unread, high }) => ({
      projectId,
      syncedAt,
      stale: stale === 1,
      counts: { needs, ready, unread, ...(high === null ? {} : { high }) },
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
