// SQLite persistence helpers for architecture snapshots, sparkline history, "Keep as-is" suppressions,
// opt-in settings, and bounded review session lifecycle rows.
import { defaultScheduleForAutoRefresh, nextAuditRunAt, type ArchitectureAuditSchedule, type ArchitectureWindowDays, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import type { ArchitectureReviewData, ReviewDepth } from './review';
import { SCANNER_VERSION, type ArchitectureScanSnapshot } from './scanner';

type HistoryPoint = RpcOutput<'architecture.get'>['history'][number];

const HISTORY_LIMIT = 12;
const MAX_SNAPSHOTS_PER_WINDOW = 20;

const LATEST_ANY = 'FROM architecture_snapshots ORDER BY scanned_at DESC, id DESC LIMIT 1';
const LATEST_BY_WINDOW = 'FROM architecture_snapshots WHERE window_days = ? ORDER BY scanned_at DESC, id DESC LIMIT 1';
const SNAPSHOT_COLS = 'id, window_days AS windowDays, snapshot_json AS snapshotJson';
const LATEST_SNAPSHOT_BY_WINDOW = `SELECT ${SNAPSHOT_COLS} ${LATEST_BY_WINDOW}`;
const LATEST_SNAPSHOT_ANY = `SELECT ${SNAPSHOT_COLS} ${LATEST_ANY}`;
const HISTORY_QUERY = `SELECT scanned_at AS scannedAt, commit_sha AS commitSha, health_pct AS healthPct,
  watch_pct AS watchPct, trouble_pct AS troublePct, trouble_count AS troubleCount,
  watch_count AS watchCount, finding_count AS findingCount, file_count AS fileCount
  FROM architecture_snapshots WHERE window_days = ? ORDER BY scanned_at DESC, id DESC LIMIT ${HISTORY_LIMIT}`;
const INSERT_SNAPSHOT = `INSERT INTO architecture_snapshots
  (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, finding_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const PRUNE_OLD_SNAPSHOTS = `DELETE FROM architecture_snapshots
  WHERE window_days = ?1 AND id NOT IN (
    SELECT id FROM architecture_snapshots WHERE window_days = ?1 ORDER BY scanned_at DESC, id DESC LIMIT ${MAX_SNAPSHOTS_PER_WINDOW}
  ) RETURNING id, json_extract(snapshot_json, '$.review.completedPasses.replyHash') AS replyHash`;
const OTHER_REVIEW_TARGETS = `SELECT id, json_extract(snapshot_json, '$.findings') AS findings
  FROM architecture_snapshots WHERE id <> ? AND id IN ((SELECT id ${LATEST_BY_WINDOW}), (SELECT id ${LATEST_ANY}))`;
const UPDATE_REVIEW_WITH_COUNT = `UPDATE architecture_snapshots AS snapshot
  SET snapshot_json = json_set(snapshot_json, '$.review', json(?)), finding_count = counts.value
  FROM json_each(?) AS counts WHERE snapshot.id = counts.key RETURNING id`;
const SET_DEEP_PLAN = "UPDATE architecture_snapshots SET snapshot_json = json_set(snapshot_json, '$.deepPlan', json(?)) WHERE id = ?";
const CLEAR_DEEP_PLAN = "UPDATE architecture_snapshots SET snapshot_json = json_remove(snapshot_json, '$.deepPlan') WHERE id = ?";
const LATEST_VERSION_BY_WINDOW = `SELECT coalesce(json_extract(snapshot_json, '$.scannerVersion'), 0) AS version ${LATEST_BY_WINDOW}`;
const DELETE_LEGACY_SNAPSHOTS = `DELETE FROM architecture_snapshots
  WHERE window_days = ? AND coalesce(json_extract(snapshot_json, '$.scannerVersion'), 0) < ?
  RETURNING id, json_extract(snapshot_json, '$.review.completedPasses.replyHash') AS replyHash`;
const LATEST_REVIEW_META = `SELECT json_extract(snapshot_json, '$.review.reviewedAt') AS reviewedAt,
  json_extract(snapshot_json, '$.review.depth') AS depth, json_extract(snapshot_json, '$.review.reviewCommitId') AS commitId ${LATEST_ANY}`;
const SUPPRESSIONS_QUERY = 'SELECT finding_key AS key, kept_as_is AS keptAsIs, note FROM architecture_suppressions';
const ARCH_ENABLED_QUERY = 'SELECT architecture_enabled AS enabled FROM project_settings WHERE id = 1';
const SET_ARCH_ENABLED = `UPDATE project_settings SET architecture_enabled = $enabled,
  architecture_schedule_updated_at = CASE
    WHEN architecture_enabled = 0 AND $enabled = 1 AND json_extract(architecture_schedule_json, '$.mode') = 'event'
    THEN coalesce(architecture_schedule_updated_at, 0) + 1 ELSE architecture_schedule_updated_at END
  WHERE id = 1`;
const AUTO_REFRESH_QUERY = `SELECT architecture_auto_refresh AS enabled, architecture_last_auto_refresh_at AS lastAt
  FROM project_settings WHERE id = 1`;
// The old toggle wins over a schedule the owner picked earlier: clearing the schedule lets the toggle decide again.
const SET_AUTO_REFRESH = 'UPDATE project_settings SET architecture_auto_refresh = $enabled, architecture_schedule_json = NULL WHERE id = 1';
const SCHEDULE_QUERY = `SELECT architecture_schedule_json AS json, architecture_schedule_updated_at AS updatedAt
  FROM project_settings WHERE id = 1`;
const SET_SCHEDULE = `UPDATE project_settings SET architecture_schedule_json = ?, architecture_schedule_updated_at = ?,
  architecture_auto_refresh = ? WHERE id = 1`;
const SET_LAST_AUTO_REFRESH = 'UPDATE project_settings SET architecture_last_auto_refresh_at = ? WHERE id = 1';
const UPSERT_SUPPRESSION = `INSERT INTO architecture_suppressions (finding_key, kept_as_is, note, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?) ON CONFLICT(finding_key) DO UPDATE SET kept_as_is = excluded.kept_as_is, note = excluded.note, updated_at = excluded.updated_at`;

const ADD_ACTIVE_REVIEW = "INSERT INTO lead_background (kind, work_key, started_at, detail) VALUES ('review', ?, ?, ?)";
const SET_REVIEW_DETAIL = "UPDATE lead_background SET detail = ? WHERE kind = 'review' AND work_key = ? AND json_type(detail, '$.published') IS NULL";
const ACTIVE_REVIEWS = "SELECT work_key AS runId, detail FROM lead_background WHERE kind = 'review'";
const REMOVE_ACTIVE_REVIEW = "DELETE FROM lead_background WHERE kind = 'review' AND work_key = ?";
/** Selecting from `sessions` makes a chat that no longer exists subscribe nothing. */
const ADD_REVIEW_WATCH = `INSERT INTO lead_watch (kind, work_key, session_id) SELECT 'review', ?, id FROM sessions WHERE id = ?
  ON CONFLICT DO NOTHING`;
const LIVE_REVIEW_WATCHERS = `SELECT s.id FROM lead_watch AS w JOIN sessions AS s ON s.id = w.session_id
  WHERE w.kind = 'review' AND w.work_key = ? AND s.ended_at IS NULL AND s.archived_at IS NULL`;

export const ENSURE_BACKGROUND_OWNER = `INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, ended_at)
  VALUES (?, 'Background', 'internal', 'closed', ?, ?, ?) ON CONFLICT (id) DO NOTHING`;
export const ADD_REVIEW_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, parent_session_id, title, state, created_at, updated_at)
  VALUES (?, 'Architecture', ?, ?, ?, ?, 'Architecture review', 'open', ?, ?)`;
export const CLOSE_REVIEW_SESSION = "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1) WHERE id = ?2";
export const LAST_ASSISTANT_ITEM = `SELECT id FROM items WHERE session_id = ? AND kind IN ('assistant_message', 'agent_message_chunk') ORDER BY ordinal DESC LIMIT 1`;
export const TOOL_CALL_ITEMS = `SELECT id FROM items WHERE session_id = ? AND kind = 'tool_call' ORDER BY ordinal`;
export const LAST_TOOL_CALL_ITEM = `SELECT id FROM items WHERE session_id = ? AND kind = 'tool_call' ORDER BY ordinal DESC LIMIT 1`;

/** What is kept of a queued or running review, enough to write its card after a restart. Stays under 2 KB. */
export interface ActiveReviewDetail {
  readonly published?: { at: number; incomplete: boolean };
  readonly windowDays: ArchitectureWindowDays;
  readonly depth: ReviewDepth;
  readonly startedAt: number;
  readonly runner: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly label: string;
  readonly progressPct: number;
}

/** A label names a file being read, so it is cut to keep the detail within its bound. */
const detailJson = (detail: ActiveReviewDetail): string => JSON.stringify({ ...detail, label: detail.label.slice(0, 200) });

// Review writes belong to the caller's transaction.
export const addActiveReview = (conn: Pick<SqlConnection, 'prepare'>, runId: string, detail: ActiveReviewDetail): void => {
  conn.prepare(ADD_ACTIVE_REVIEW).run(runId, detail.startedAt, detailJson(detail));
};

export const setReviewDetail = (conn: Pick<SqlConnection, 'prepare'>, runId: string, detail: ActiveReviewDetail): void => {
  conn.prepare(SET_REVIEW_DETAIL).run(detailJson(detail), runId);
};

export function markPublished(conn: SqlConnection, runId: string, at: number, incomplete: boolean): void {
  const result = conn.prepare(`UPDATE lead_background SET detail = json_set(detail, '$.published', json(?))
    WHERE kind = 'review' AND work_key = ?`).run(JSON.stringify({ at, incomplete }), runId);
  if (!result.changes) throw new Error('Missing Architecture review at publication');
}

export function reviewDetail(conn: SqlConnection, runId: string): ActiveReviewDetail | undefined {
  const row = conn.prepare("SELECT detail FROM lead_background WHERE kind = 'review' AND work_key = ?").get(runId);
  return row ? JSON.parse(String(row.detail)) as ActiveReviewDetail : undefined;
}

/** Its watchers go with it. */
export const removeActiveReview = (conn: Pick<SqlConnection, 'prepare'>, runId: string): void => {
  conn.prepare(REMOVE_ACTIVE_REVIEW).run(runId);
};

/** False when the chat already watches the review, or is gone. */
export const addReviewWatch = (conn: Pick<SqlConnection, 'prepare'>, runId: string, sessionId: string): boolean =>
  Number(conn.prepare(ADD_REVIEW_WATCH).run(runId, sessionId).changes) > 0;

export const liveReviewWatchers = (conn: Pick<SqlConnection, 'prepare'>, runId: string): string[] =>
  (conn.prepare(LIVE_REVIEW_WATCHERS).all(runId) as { id: string }[]).map(({ id }) => id);

export const activeReviews = (conn: Pick<SqlConnection, 'prepare'>): { runId: string; detail: ActiveReviewDetail }[] =>
  (conn.prepare(ACTIVE_REVIEWS).all() as { runId: string; detail: string }[])
    .map(({ runId, detail }) => ({ runId, detail: JSON.parse(detail) as ActiveReviewDetail }));

export interface SnapshotRow {
  readonly id: string;
  readonly windowDays: number;
  readonly snapshotJson: string;
}

export interface StoredSnapshot extends Omit<ArchitectureScanSnapshot, 'scannerVersion'> {
  readonly scannerVersion?: number;
  readonly review?: ArchitectureReviewData | null;
  /** Why the last automatic Deep audit was skipped; carried across scans until an audit completes. */
  readonly deepPlan?: RpcOutput<'architecture.get'>['deepPlan'];
}

export interface SuppressionEntry {
  readonly keptAsIs: boolean;
  readonly note: string | null;
}

export const parseStoredSnapshot = (raw: string): StoredSnapshot | null => {
  try { return JSON.parse(raw) as StoredSnapshot; } catch { return null; }
};

export const readSuppressions = (conn: Pick<SqlConnection, 'prepare'>): Map<string, SuppressionEntry> => {
  const rows = conn.prepare(SUPPRESSIONS_QUERY).all() as { key: string; keptAsIs: number; note: string | null }[];
  return new Map(rows.map((row) => [row.key, { keptAsIs: row.keptAsIs === 1, note: row.note }]));
};

export const latestReview = (conn: Pick<SqlConnection, 'prepare'>): ArchitectureReviewData | null => {
  const row = latestAnySnapshotRow(conn);
  return (row ? parseStoredSnapshot(row.snapshotJson)?.review : null) ?? null;
};

export const latestSnapshotId = (conn: SqlConnection, windowDays: ArchitectureWindowDays) =>
  conn.prepare(`SELECT id ${LATEST_BY_WINDOW}`).get(windowDays)?.id;

export const latestSnapshotRow = (conn: Pick<SqlConnection, 'prepare'>, windowDays: ArchitectureWindowDays) =>
  conn.prepare(LATEST_SNAPSHOT_BY_WINDOW).get(windowDays) as SnapshotRow | undefined;

export const latestAnySnapshotRow = (conn: Pick<SqlConnection, 'prepare'>) =>
  conn.prepare(LATEST_SNAPSHOT_ANY).get() as SnapshotRow | undefined;

/** Moves a review written against an older scanner's part IDs onto the parts now at the same paths, clearing IDs with no match. */
function remapReviewParts(review: ArchitectureReviewData, before: StoredSnapshot['parts'], after: StoredSnapshot['parts']): ArchitectureReviewData {
  const pathByOldId = new Map(before.map((part) => [part.id, part.path]));
  const idByPath = new Map(after.map((part) => [part.path, part.id]));
  const ids = new Set(idByPath.values());
  const remap = (id: string): string | null => {
    const path = pathByOldId.get(id);
    if (path !== undefined) return idByPath.get(path) ?? null;
    return ids.has(id) ? id : null;
  };
  const parts = Object.entries(review.parts).flatMap(([id, part]) => { const next = remap(id); return next ? [[next, part] as const] : []; });
  return {
    ...review, parts: Object.fromEntries(parts),
    ...(review.roles ? { roles: review.roles.map((role) => ({ ...role, partId: role.partId ? remap(role.partId) : null })) } : {}),
  };
}

/** What a new scan takes over from the latest snapshot: the paid review and the note of a skipped audit. */
const readCarried = (conn: Pick<SqlConnection, 'prepare'>, parts: StoredSnapshot['parts']) => {
  const row = latestAnySnapshotRow(conn);
  const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
  const review = stored?.review ?? null;
  return {
    deepPlan: stored?.deepPlan,
    review: review && (stored!.scannerVersion ?? 0) < SCANNER_VERSION ? remapReviewParts(review, stored!.parts, parts) : review,
  };
};

export const readHistory = (conn: Pick<SqlConnection, 'prepare'>, windowDays: number): HistoryPoint[] =>
  [...(conn.prepare(HISTORY_QUERY).all(windowDays) as unknown as HistoryPoint[])].reverse();

export const isArchitectureEnabled = (conn: Pick<SqlConnection, 'prepare'>): boolean =>
  (conn.prepare(ARCH_ENABLED_QUERY).get() as { enabled: number } | undefined)?.enabled === 1;

export const readAutoRefresh = (conn: Pick<SqlConnection, 'prepare'>): { autoRefresh: boolean; lastAutoRefreshAt: number | null } => {
  const row = conn.prepare(AUTO_REFRESH_QUERY).get() as { enabled: number; lastAt: number | null } | undefined;
  return { autoRefresh: row?.enabled === 1, lastAutoRefreshAt: row?.lastAt ?? null };
};

/** The chosen Deep audit schedule, or the one the old auto-refresh toggle implies while none was chosen; `updatedAt` also fences event deliveries across re-enablement. */
export function readAuditScheduleConfig(conn: Pick<SqlConnection, 'prepare'>): { schedule: ArchitectureAuditSchedule; updatedAt: number | null } {
  const row = conn.prepare(SCHEDULE_QUERY).get() as { json: string | null; updatedAt: number | null } | undefined;
  if (row?.json) return { schedule: JSON.parse(row.json) as ArchitectureAuditSchedule, updatedAt: row.updatedAt };
  return { schedule: defaultScheduleForAutoRefresh(readAutoRefresh(conn).autoRefresh), updatedAt: row?.updatedAt ?? null };
}

/** When a time-based schedule is next due: after the later of its last automatic run and its being chosen. */
export function nextScheduledRunAt(conn: Pick<SqlConnection, 'prepare'>): number | null {
  const { schedule, updatedAt } = readAuditScheduleConfig(conn);
  return nextAuditRunAt(schedule, Math.max(readAutoRefresh(conn).lastAutoRefreshAt ?? 0, updatedAt ?? 0));
}

export function setAuditSchedule(conn: SqlConnection, schedule: ArchitectureAuditSchedule, nowMs: number): void {
  conn.transaction(() => {
    conn.prepare(SET_SCHEDULE).run(JSON.stringify(schedule), nowMs, schedule.mode === 'manual' ? 0 : 1);
    conn.changed('project_settings', 1);
  });
}

/** The auto-refresh switch and schedule a view carries. */
export function readViewSettings(conn: Pick<SqlConnection, 'prepare'>) {
  return { ...readAutoRefresh(conn), schedule: readAuditScheduleConfig(conn).schedule, nextRunAt: nextScheduledRunAt(conn) };
}

/** The daily Deep audit as the schedules screen shows it, or null while the map is off; reads only the review's header. */
export function readAuditSchedule(conn: Pick<SqlConnection, 'prepare'>): RpcOutput<'triggers.list'>['architectureSchedule'] {
  if (!isArchitectureEnabled(conn)) return null;
  const meta = conn.prepare(LATEST_REVIEW_META).get() as { reviewedAt: number | null; depth: 'fast' | 'deep' | null; commitId: string | null } | undefined;
  const { autoRefresh, lastAutoRefreshAt } = readAutoRefresh(conn);
  return {
    autoRefresh, lastAutoRefreshAt, schedule: readAuditScheduleConfig(conn).schedule, nextRunAt: nextScheduledRunAt(conn),
    lastReviewedAt: meta?.reviewedAt ?? null, lastDepth: meta?.depth ?? null,
    active: autoRefresh && !!meta?.commitId,
  };
}

const updateSettings = (conn: SqlConnection, sql: string, enabled: boolean): void => {
  conn.transaction(() => {
    conn.prepare(sql).run({ $enabled: Number(enabled) });
    conn.changed('project_settings', 1);
  });
};

export const setArchitectureEnabled = (conn: SqlConnection, enabled: boolean): void => updateSettings(conn, SET_ARCH_ENABLED, enabled);

export const setAutoRefresh = (conn: SqlConnection, enabled: boolean): void => updateSettings(conn, SET_AUTO_REFRESH, enabled);

export function writeAutoRefresh(conn: SqlConnection, at: number): void {
  conn.prepare(SET_LAST_AUTO_REFRESH).run(at);
  conn.changed('project_settings', 1);
}

export const recordAutoRefresh = (conn: SqlConnection, at: number): void => conn.transaction(() => writeAutoRefresh(conn, at));

export const upsertSuppression = (
  conn: SqlConnection,
  input: { readonly findingKey: string; readonly keptAsIs: boolean; readonly note?: string | null | undefined },
  at: number,
): void => {
  conn.transaction(() => {
    conn.prepare(UPSERT_SUPPRESSION).run(input.findingKey, input.keptAsIs ? 1 : 0, input.note ?? null, at, at);
    conn.changed('architecture_suppressions', input.findingKey);
  });
};

export const latestScannerVersion = (conn: Pick<SqlConnection, 'prepare'>, windowDays: number): number | null =>
  (conn.prepare(LATEST_VERSION_BY_WINDOW).get(windowDays) as { version: number } | undefined)?.version ?? null;

export function listedFindingCount(findings: StoredSnapshot['findings'], review: ArchitectureReviewData | null): number {
  return findings.length + (review?.semanticFindings?.filter((finding) => finding.status !== 'may_be_fixed').length ?? 0);
}

type DeletedRow = { readonly id: string; readonly replyHash: string | null };

/** `refreshReview` re-marks the carried-over review against the files just scanned. Returns the saved Deep audit answers
 *  the dropped rows named, for the caller to sweep once nothing else does. */
export function saveSnapshotRow(
  conn: SqlConnection, scan: ArchitectureScanSnapshot, refreshReview: (review: ArchitectureReviewData) => ArchitectureReviewData = (review) => review,
): string[] {
  const id = randomUUID();
  const dropped: DeletedRow[] = [];
  conn.transaction(() => {
    const previousVersion = latestScannerVersion(conn, scan.windowDays);
    const { review: carried, deepPlan } = readCarried(conn, scan.parts);
    const payload = { ...scan, scannerVersion: SCANNER_VERSION, review: carried ? refreshReview(carried) : null, ...(deepPlan ? { deepPlan } : {}) };
    conn.prepare(INSERT_SNAPSHOT).run(
      id, payload.commitSha, payload.windowDays, payload.fileCount, payload.healthPct, payload.watchPct,
      payload.troublePct, payload.troubleCount, payload.watchCount, listedFindingCount(payload.findings, payload.review), payload.cycleCount,
      payload.outdatedDocCount, JSON.stringify(payload), payload.scannedAt,
    );
    conn.changed('architecture_snapshots', id);
    if (previousVersion !== null && previousVersion < SCANNER_VERSION) {
      dropped.push(...conn.prepare(DELETE_LEGACY_SNAPSHOTS).all(scan.windowDays, SCANNER_VERSION) as DeletedRow[]);
    }
    dropped.push(...conn.prepare(PRUNE_OLD_SNAPSHOTS).all(scan.windowDays) as DeletedRow[]);
    for (const row of dropped) conn.changed('architecture_snapshots', row.id);
  });
  return dropped.flatMap((row) => row.replyHash ?? []);
}

/** The write of {@link updateSnapshotReview}, for a caller already inside a transaction. */
export function writeSnapshotReview(
  conn: SqlConnection,
  id: string,
  windowDays: ArchitectureWindowDays,
  review: ArchitectureReviewData,
  findingCount: number,
  auditPublished = false,
): void {
  // A scan can finish during analysis. Propagate the review, but count against each target's own evidence.
  const others = conn.prepare(OTHER_REVIEW_TARGETS).all(id, windowDays) as { id: string; findings: string | null }[];
  const counts = new Map([[id, findingCount]]);
  for (const row of others) {
    const findings = JSON.parse(row.findings ?? '[]') as StoredSnapshot['findings'];
    counts.set(row.id, listedFindingCount(findings, review));
  }
  const rows = conn.prepare(UPDATE_REVIEW_WITH_COUNT).all(JSON.stringify(review), JSON.stringify(Object.fromEntries(counts)));
  for (const row of rows as { id: string }[]) {
    conn.changed('architecture_snapshots', row.id);
  }
  // Only publishing a complete audit answers an earlier note that one was skipped; a later Fast review leaves it.
  if (auditPublished) {
    for (const row of rows as { id: string }[]) conn.prepare(CLEAR_DEEP_PLAN).run(row.id);
  }
}

/** `alongside` is written in the same transaction. */
export function updateSnapshotReview(
  conn: SqlConnection,
  id: string,
  windowDays: ArchitectureWindowDays,
  review: ArchitectureReviewData,
  findingCount: number,
  alongside: () => void = () => undefined,
): void {
  conn.transaction(() => {
    writeSnapshotReview(conn, id, windowDays, review, findingCount);
    alongside();
  });
}

/** Notes on the window's latest snapshot why no automatic Deep audit ran. */
export function saveSkippedAudit(conn: SqlConnection, id: string, plan: NonNullable<StoredSnapshot['deepPlan']>): void {
  conn.transaction(() => {
    conn.prepare(SET_DEEP_PLAN).run(JSON.stringify(plan), id);
    conn.changed('architecture_snapshots', id);
  });
}
