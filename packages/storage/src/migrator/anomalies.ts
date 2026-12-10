// The known faults of live v2 stores, each healed explicitly and reported one line per row, so the v3 store is clean
// and the owner can see what changed. Each healer runs on the v3 connection with the v2 store attached as `v2`, inside
// the project's migration transaction, after the rows it looks at are copied.
import type { DatabaseSync } from 'node:sqlite';
import type { MigrationReport } from './report';
import { runnerOf } from './workflows';

/** v2 tables that hold no rows on any live store: retired, never carried. */
export const EMPTY_TABLES = ['drafts', 'gates', 'loops', 'milestones', 'review_findings', 'reviews', 'slice_checks', 'slice_prs'];
/**
 * v2 tables that only shadow facts kept elsewhere: export hashes of files v3 rewrites from its rows (`plan_exports`),
 * the parse cache of each milestone's `roadmap.md` (`plan_lists`, whose slices and milestones come from `plan_slices`
 * and `plan_milestones`), release-tag numbering `releases` already carries (`milestone_tags`), and UI "seen" marks.
 */
export const SHADOW_TABLES = ['plan_exports', 'plan_lists', 'milestone_tags', 'delivered_seen'];

const lines = (db: DatabaseSync, sql: string): Record<string, unknown>[] => db.prepare(sql).all() as Record<string, unknown>[];

/** A retired table that does hold rows is still retired, but the rows it loses are reported. */
export function reportRetiredRows(db: DatabaseSync, tables: ReadonlySet<string>, report: MigrationReport): void {
  for (const table of EMPTY_TABLES.filter((name) => tables.has(name))) {
    const { n } = db.prepare(`SELECT count(*) AS n FROM v2."${table}"`).get() as { n: number };
    if (n > 0) report.anomalies.push(`retired table ${table} held ${n} rows, not carried`);
  }
}

/**
 * Mail to a known session whose v2 sender is no session (`'relay'` for Relay's own notes) is carried as a system note:
 * v3's `sender_session_id` is NULL for those, never a name that breaks its foreign key. Mail to no known session is
 * not carried, and reported.
 */
export function healMailSenders(db: DatabaseSync, report: MigrationReport): void {
  for (const row of lines(db, `SELECT m.id, m.sender, m.recipient, rc.id IS NOT NULL AS delivered FROM v2.messages AS m
    LEFT JOIN main.sessions AS rc ON rc.id = m.recipient
    WHERE rc.id IS NULL OR NOT EXISTS (SELECT 1 FROM main.sessions AS s WHERE s.id = m.sender) ORDER BY m.sequence`)) {
    report.anomalies.push(row['delivered'] === 1
      ? `mail ${String(row['id'])} from "${String(row['sender'])}" carried as a system note (no sender session)`
      : `mail ${String(row['id'])} to "${String(row['recipient'])}" skipped (no recipient session)`);
  }
}

/** A run whose `spec_path` names no slice on the roadmap keeps its history with no slice: the dangling link is cleared. */
export function healDanglingSpecPaths(db: DatabaseSync, report: MigrationReport): void {
  for (const row of lines(db, `SELECT r.id, r.spec_path FROM v2.runs AS r
    WHERE r.spec_path IS NOT NULL AND NOT EXISTS (SELECT 1 FROM temp.slice_map AS m WHERE m.spec_path = r.spec_path) ORDER BY r.id`)) {
    report.anomalies.push(`run ${String(row['id'])}: spec_path ${String(row['spec_path'])} names no slice, cleared`);
  }
}

/**
 * v2's put-back (`putBack` in `sliceRecordMarks.ts`) set the slice to `planned` but noted a `state` event with no
 * state, so the event never closed (the `M19/06` record carries one). Each is closed at the state it moved to.
 */
export function closeUnclosedEvents(db: DatabaseSync, report: MigrationReport): void {
  const closed = db.prepare(`UPDATE pipeline_events SET to_state = 'planned' WHERE kind = 'state' AND to_state IS NULL
    RETURNING id, slice_id`).all();
  for (const row of closed) report.anomalies.push(`slice ${String(row['slice_id'])}: unclosed state event ${String(row['id'])} closed as planned`);
}

/** Session runner names v3 has no runner for: carried as they were, and reported. */
export function reportUnknownRunners(db: DatabaseSync, report: MigrationReport): void {
  for (const row of lines(db, 'SELECT runner_kind, count(*) AS n FROM v2.sessions GROUP BY runner_kind ORDER BY runner_kind')) {
    const name = String(row['runner_kind']);
    if (runnerOf(name) === undefined) report.anomalies.push(`${String(row['n'])} sessions name unknown runner "${name}"`);
  }
}

/** Turns of a dispatch's session whose time falls in none of its dispatches keep no dispatch, and are counted. */
export function reportUnmatchedTurns(db: DatabaseSync, report: MigrationReport): void {
  const { n } = db.prepare(`SELECT count(*) AS n FROM turns AS t
    WHERE t.dispatch_id IS NULL AND EXISTS (SELECT 1 FROM temp.dispatch_window AS w WHERE w.session_id = t.session_id)`).get() as { n: number };
  if (n > 0) report.anomalies.push(`${n} turns of dispatch sessions fall in no dispatch's time and keep none`);
}
