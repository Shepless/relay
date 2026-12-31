import type { SqlConnection } from '../migrations/runner';
import type { Previews } from './previews';

const TABLE = 'host_inbox_state';

/** One version of a host alert or a preview one (which names its project). */
interface HostAlertRef {
  readonly kind: string;
  readonly entityId: string;
  readonly occurrence: string;
  readonly projectId?: string | null;
}

/** What is remembered about one alert; it holds only for `occurrence`. */
interface HostAlertState {
  readonly kind: string;
  readonly entityId: string;
  readonly projectId: string | null;
  readonly occurrence: string;
  readonly snoozedUntil: number | null;
  /** When it was last sent; one sent before `snoozedUntil` is due again once that passes. */
  readonly alertedAt: number | null;
}

const FACTS = ['snoozed_until', 'alerted_at'] as const;
type Fact = (typeof FACTS)[number];

/** Sets one fact of an alert; a new occurrence starts with the other forgotten. */
const upsert = (fact: Fact): string => `INSERT INTO host_inbox_state (kind, entity_id, project_id, occurrence, ${fact})
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (kind, entity_id) DO UPDATE SET project_id = excluded.project_id, occurrence = excluded.occurrence, ${FACTS.map((column) =>
    column === fact ? `${column} = excluded.${column}` : `${column} = CASE WHEN occurrence = excluded.occurrence THEN ${column} END`,
  ).join(', ')}`;

/**
 * The `host_inbox_state` table: the owner's snooze of host and preview alerts, and which were sent. The
 * alerts themselves are read from their sources, never stored. Removing a project removes its rows.
 */
export class HostInboxState {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Only the requested preview can join the host-wide sign-ins and worker requests. */
  failedPreview(projectId: string) {
    return this.conn.prepare(`SELECT project_id AS projectId, failure_occurrence AS failureOccurrence, last_active_at AS lastActiveAt
      FROM previews WHERE project_id = ? AND state = 'failed'`).all(projectId) as ReturnType<Previews['failed']>;
  }

  list(projectId?: string): HostAlertState[] {
    return this.conn
      .prepare(`SELECT kind, entity_id AS entityId, project_id AS projectId, occurrence, snoozed_until AS snoozedUntil,
        alerted_at AS alertedAt FROM host_inbox_state
        ${projectId === undefined ? '' : 'WHERE (project_id = ? OR project_id IS NULL) AND snoozed_until IS NOT NULL'}`)
      .all(...(projectId === undefined ? [] : [projectId])) as unknown as HostAlertState[];
  }

  snooze(ref: HostAlertRef, until: number): void {
    this.set(ref, 'snoozed_until', until);
  }

  unsnooze(ref: HostAlertRef): void {
    this.set(ref, 'snoozed_until', null);
  }

  markAlerted(ref: HostAlertRef): void {
    this.set(ref, 'alerted_at', this.now());
  }

  /**
   * Forgets every alert not in `live`, which lists all that are raised now: a cleared one, or an older occurrence of one.
   * Returns how many were forgotten.
   */
  retain(live: readonly HostAlertRef[]): number {
    return this.conn.transaction(() => {
      const removed = Number(
        this.conn
          .prepare(`DELETE FROM host_inbox_state WHERE (kind, entity_id, occurrence) NOT IN
            (SELECT value ->> 'kind', value ->> 'entityId', value ->> 'occurrence' FROM json_each(?))`)
          .run(JSON.stringify(live)).changes,
      );
      if (removed > 0) this.conn.changed(TABLE, '*');
      return removed;
    });
  }

  private set(ref: HostAlertRef, fact: Fact, value: number | null): void {
    this.conn.transaction(() => {
      this.conn.prepare(upsert(fact)).run(ref.kind, ref.entityId, ref.projectId ?? null, ref.occurrence, value);
      this.conn.changed(TABLE, ref.entityId);
    });
  }
}
