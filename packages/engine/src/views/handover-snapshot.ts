// Part A of a handover brief: the project's live facts, read from project.db (never asked of a model) when a fresh
// Lead chat is made. Every list is told as its exact total, its newest items and the tool that reads the rest, so a busy
// project always hands over; descriptive text is shortened, and each row keeps the id to read the rest by.
import {
  recordTitleOf, sliceStatusOf, type LifecycleState, type SliceHold, type SliceStatus,
} from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { recentRecords } from '../files/record-index';
import { releaseMembers } from '../release/store';
import { clip } from './chat-items';
import { HOLD_COLUMNS, holdOf, RUNTIME_JOIN, type HoldColumns } from './plan';
import { RANK } from './work-rail';

/** The most of each list a handover names; the rest are counted, and read with the tool `READ` names. */
const NAMED = { liveSlices: 40, awaitingRelease: 20, openReleases: 8, members: 5, activeRuns: 16, pendingDecisions: 16, backgroundWork: 16, reminders: 20 } as const;
const READ = {
  liveSlices: 'roadmap, action status',
  awaitingRelease: 'roadmap, action status with state completed',
  openReleases: 'roadmap, action releases',
  members: 'roadmap, action releases',
  activeRuns: 'their cards are in chat_history; worker_read with a runId reads one',
  pendingDecisions: 'their cards are in chat_history; worker_read with a runId reads one',
  backgroundWork: 'roadmap, action releases for landings; architecture_read for reviews',
  reminders: 'reminder, action list',
} as const;
/** The bytes of Part A and of the whole brief. */
const SNAPSHOT_MAX_BYTES = 20 * 1024;
const ENVELOPE_MAX_BYTES = 32 * 1024;
const [TITLE_BYTES, NOTE_BYTES] = [120, 200];
/** Over budget, every descriptive text is cut to the first of these that fits; ids, states and counts stay whole. */
const TIGHTER_BYTES = [64, 32] as const;
const DESCRIPTIVE: ReadonlySet<string> = new Set(['title', 'holdReason', 'blocker', 'objective', 'note', 'doing']);

/** The stored review's identity, without reading it: enough to tell that the facts told from it moved. */
const ARCH_SETTINGS = 'SELECT architecture_enabled AS enabled FROM project_settings WHERE id = 1';
// Only what is published. Live unit progress moves many times a minute and is not part of what is handed over.
const ARCH_RUN = 'SELECT run_id AS runId, commit_sha AS commitSha, state, updated_at AS updatedAt FROM architecture_stage2_runs WHERE id = 1';
const ARCH_OPEN_ISSUES = `SELECT count(*) AS n FROM architecture_finding_enrichments AS f
  LEFT JOIN architecture_finding_decisions AS d ON d.finding_id = f.finding_id
  WHERE f.suppressed_as_expected = 0
    AND (d.status IS NULL OR d.status <> 'ignored' OR (d.expires_at IS NOT NULL AND d.expires_at <= ?))`;
const ARCH_ISSUE_REV = 'SELECT count(*) AS total, coalesce(max(updated_at), 0) AS latest FROM architecture_finding_decisions';
const RECORD_REVISION = 'SELECT path, mtime_ms AS mtimeMs FROM saved_record WHERE kind = ? ORDER BY mtime_ms DESC, path LIMIT 3';

function isArchitectureEnabled(conn: Reader): boolean {
  const row = conn.prepare(ARCH_SETTINGS).get() as { enabled: number } | undefined;
  return row?.enabled === 1;
}

/** The whole brief is over its byte budget, and the old chat stays in charge. */
export class HandoverTooLargeError extends Error {
  constructor() {
    super('Too much to hand over');
  }
}

const SLICE_COLUMNS = `s.id AS sliceId, s.milestone_id AS milestoneId, m.code AS milestoneCode, ${RANK} AS rank, s.title, s.state,
  ${HOLD_COLUMNS}, pr.next_retry_at AS retryAt, s.current_step AS step, s.queued_seq AS queuedSeq, s.updated_at AS updatedAt, pr.run_id AS runId,
  s.delivery_branch AS branch, s.pr_url AS pr`;
const SLICE_FROM = `JOIN milestones AS m ON m.id = s.milestone_id ${RUNTIME_JOIN}`;
/** Queued and running work (`slices_active`), then anything else held (`slices_held`). Held work is named first, then the
 *  most recently changed; `total` and a queued slice's place are counted over all of it. */
const LIVE_SLICES = `SELECT *, count(*) OVER () AS total,
    row_number() OVER (PARTITION BY state = 'queued' AND unifiedCode IS NULL ORDER BY queuedSeq, updatedAt, sliceId) AS queuePosition
  FROM (SELECT ${SLICE_COLUMNS} FROM slices AS s ${SLICE_FROM} WHERE s.state IN ('queued', 'active')
    UNION ALL SELECT ${SLICE_COLUMNS} FROM slices AS s INDEXED BY slices_held ${SLICE_FROM}
      WHERE s.hold_code IS NOT NULL AND s.state IN ('planned', 'completed'))
  ORDER BY unifiedCode IS NOT NULL DESC, updatedAt DESC, sliceId LIMIT ${NAMED.liveSlices}`;
const UNRELEASED = "FROM slices AS s INDEXED BY slices_unreleased_completed WHERE s.state = 'completed' AND s.release_id IS NULL";
const AWAITING_COUNT = `SELECT count(*) AS total ${UNRELEASED}`;
const AWAITING = `SELECT s.id AS sliceId, s.title ${UNRELEASED} ORDER BY s.updated_at DESC, s.id LIMIT ${NAMED.awaitingRelease}`;
const MILESTONES = 'SELECT id AS milestoneId, code, title FROM milestones WHERE id IN (SELECT value FROM json_each(?)) ORDER BY position, id';
const LATEST_STEP = 'FROM step_dispatches AS d WHERE d.run_id = u.id ORDER BY d.rowid DESC LIMIT 1';
const OPEN_RELEASES = `SELECT count(*) OVER () AS total, g.id AS releaseId, g.version, g.title, g.target, g.state, g.milestone_id AS milestoneId, u.id AS runId,
    (SELECT d.step_name ${LATEST_STEP}) AS step, CASE WHEN g.state = 'held' THEN (SELECT d.last_error ${LATEST_STEP}) END AS blocker,
    (SELECT json_group_array(json_object('sliceId', x.id, 'title', x.title)) FROM slices AS x WHERE x.id IN (${releaseMembers('g.id')})) AS members
  FROM releases AS g INDEXED BY releases_open LEFT JOIN runs AS u ON u.release_id = g.id AND u.ended_at IS NULL
  WHERE g.released_at IS NULL ORDER BY g.updated_at DESC, g.id LIMIT ${NAMED.openReleases}`;
const LAST_SHIPPED = `SELECT id AS releaseId, version, title, released_at AS releasedAt, commit_id AS "commit" FROM releases
  WHERE released_at IS NOT NULL ORDER BY released_at DESC, id DESC LIMIT 1`;
/** Open Playbooks and A/B tests; a slice's run and a release's are told with their slice and release. An A/B test keeps
 *  who started it on its card, a Playbook beside its workflow. */
const RUNS = `SELECT count(*) OVER () AS total, r.id AS runId, r.workflow_kind AS kind, r.objective, r.state, r.lead_session_id AS chatId,
    CASE WHEN r.trigger_id IS NOT NULL THEN 'trigger' WHEN json_valid(r.pipeline_json)
      THEN coalesce(json_extract(r.pipeline_json, '$.card.initiatedBy'), json_extract(r.pipeline_json, '$.initiatedBy')) END AS initiator,
    CASE WHEN r.workflow_kind = 'delivery' AND json_valid(r.pipeline_json) THEN json_extract(r.pipeline_json, '$.card.state') END AS trial,
    (SELECT d.step_name FROM step_dispatches AS d WHERE d.run_id = r.id ORDER BY d.rowid DESC LIMIT 1) AS step
  FROM runs AS r INDEXED BY runs_open
  WHERE r.ended_at IS NULL AND +r.slice_id IS NULL AND +r.release_id IS NULL AND +r.workflow_kind IN ('delivery', 'thinking')
  ORDER BY r.created_at DESC, r.id LIMIT ${NAMED.activeRuns}`;
/** The chat's ended A/B tests still awaiting a choice, stopped and failed ones too, each with how it ended. Read through
 *  `unsettled_trials`, whose predicate is spelled exactly. */
const DECISIONS = `SELECT count(*) OVER () AS total, id AS runId, objective, state FROM runs INDEXED BY unsettled_trials
  WHERE lead_session_id = ? AND slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery'
    AND CASE WHEN json_valid(pipeline_json) THEN json_type(pipeline_json, '$.card.decision') = 'null' ELSE 0 END
    AND ended_at IS NOT NULL ORDER BY ended_at DESC, id LIMIT ${NAMED.pendingDecisions}`;
/** Every detached landing and Architecture review under way, and whether this chat is waiting on it. */
const OBSERVED = `SELECT count(*) OVER () AS total, b.kind, b.work_key AS workId, b.started_at AS startedAt, b.detail,
    EXISTS (SELECT 1 FROM lead_watch AS w WHERE w.kind = b.kind AND w.work_key = b.work_key AND w.session_id = ?) AS reportsHere
  FROM lead_background AS b ORDER BY b.started_at DESC, b.kind, b.work_key LIMIT ${NAMED.backgroundWork}`;
const REMINDERS = `SELECT count(*) OVER () AS total, id AS reminderId, note, cron_expr AS repeats, due_at AS dueAt FROM chat_reminders
  WHERE session_id = ? AND enabled = 1 ORDER BY created_at DESC, id LIMIT ${NAMED.reminders}`;
const UNREAD = 'SELECT count(*) AS unread FROM agent_mail WHERE recipient_session_id = ? AND read_at IS NULL';
const UNREAD_REPLIES = `SELECT EXISTS (SELECT 1 FROM items WHERE session_id = ?1
  AND ordinal > (SELECT last_read_ordinal FROM sessions WHERE id = ?1)
  AND kind IN ('assistant_message', 'agent_message_chunk')) AS unread`;

interface SliceRow extends HoldColumns {
  readonly sliceId: string;
  readonly milestoneId: string;
  readonly milestoneCode: string | null;
  readonly rank: number;
  readonly title: string;
  readonly state: LifecycleState;
  readonly retryAt: number | null;
  readonly step: string | null;
  readonly queuedSeq: number | null;
  readonly updatedAt: number;
  readonly runId: string | null;
  readonly branch: string | null;
  readonly pr: string | null;
  readonly total: number;
  readonly queuePosition: number;
}

type Reader = Pick<SqlConnection, 'prepare'>;
type Row = Record<string, unknown>;

const rows = (conn: Reader, sql: string, ...args: string[]): Row[] => conn.prepare(sql).all(...args) as Row[];

interface Listing<T = Row> {
  readonly total: number;
  readonly newest: readonly T[];
  readonly more?: string;
}

const listing = <T>(category: keyof typeof READ, total: number, newest: readonly T[]): Listing<T> =>
  ({ total, newest, ...(total > newest.length ? { more: `${total - newest.length} more: ${READ[category]}` } : {}) });

/** A listing of `found`, whose every row carries the exact `total`. */
const counted = <T>(category: keyof typeof READ, found: Row[], fact: (row: Row) => T): Listing<T> =>
  listing(category, Number(found[0]?.['total'] ?? 0), found.map(({ total: _total, ...row }) => fact(row)));

const short = (value: unknown, bytes = TITLE_BYTES): string => clip(String(value).replace(/\s+/gu, ' ').trim(), bytes);

/** `row` without the fields that say nothing. */
const said = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== ''));

/** A live slice with its hold and the one display status everything here is told from. */
interface LiveSlice {
  readonly row: SliceRow;
  readonly held: SliceHold | null;
  readonly status: SliceStatus;
}

function liveSlice(row: SliceRow): LiveSlice {
  const held = holdOf(row);
  return { row, held, status: sliceStatusOf({ ...row, hold: held }) };
}

/** Its milestone is told by `code`, which `milestones` gives the id of; the id is spelled out only without one. */
function sliceFact({ row, held, status }: LiveSlice): Row {
  return said({
    sliceId: row.sliceId, code: row.milestoneCode && `${row.milestoneCode}-${row.rank}`, title: short(row.title), status: status.label,
    milestoneId: row.milestoneCode ? null : row.milestoneId, step: row.step, runId: row.runId, holdCode: held?.code, holdReason: held && short(held.reason, NOTE_BYTES),
    heldSince: held?.since, retryAt: row.retryAt, queuePosition: status.kind === 'queued' ? row.queuePosition : null, branch: row.branch, pullRequest: row.pr,
  });
}

function slicesOf(conn: Reader): { readonly liveSlices: Listing; readonly milestones: Row[] } {
  const found = (rows(conn, LIVE_SLICES) as unknown as SliceRow[]).map(liveSlice);
  const liveSlices = listing('liveSlices', found[0]?.row.total ?? 0, found.map(sliceFact));
  const ids = [...new Set(found.map(({ row }) => row.milestoneId))];
  const milestones = rows(conn, MILESTONES, JSON.stringify(ids)).map((row) => said({ ...row, title: short(row['title']) }));
  return { liveSlices, milestones };
}

function awaitingOf(conn: Reader): Listing {
  const { total } = conn.prepare(AWAITING_COUNT).get() as { total: number };
  return listing('awaitingRelease', total, rows(conn, AWAITING).map((row) => ({ ...row, title: short(row['title'], 80) })));
}

function releasesOf(conn: Reader): Listing {
  return counted('openReleases', rows(conn, OPEN_RELEASES), ({ members, title, blocker, ...release }) => {
    const all = JSON.parse(String(members)) as { sliceId: string; title: string }[];
    const named = all.slice(-NAMED.members).map(({ sliceId, title: name }) => ({ sliceId, title: short(name, 80) }));
    return said({ ...release, title: short(title), blocker: blocker === null ? null : short(blocker, NOTE_BYTES), members: listing('members', all.length, named) });
  });
}

function runsOf(conn: Reader): Listing {
  return counted('activeRuns', rows(conn, RUNS), ({ kind, objective, state, trial, ...run }) => said({
    ...run, kind: kind === 'thinking' ? 'playbook' : 'A/B test', objective: short(objective, NOTE_BYTES), state: trial ?? state,
  }));
}

function observedOf(conn: Reader, sessionId: string): Listing {
  return counted('backgroundWork', rows(conn, OBSERVED, sessionId), ({ detail, reportsHere, kind, ...work }) => {
    const { depth, windowDays, progressPct, label, milestoneId } = JSON.parse(String(detail)) as Row;
    return said({
      ...work, kind: kind === 'review' ? 'Architecture review' : 'milestone landing', reportsHere: reportsHere === 1,
      depth, windowDays, progressPct, doing: label === undefined ? undefined : short(label, 80), milestoneId,
    });
  });
}

/** Stored facts only: no scan, Git or model. Uses injected `now` for effective ignore expiry. */
function architectureOf(conn: Reader, now: number): Row {
  if (!isArchitectureEnabled(conn)) return { status: 'off' };
  const run = publishedMap(conn);
  if (!run?.commitSha) return { status: 'never scanned' };
  return said({
    status: run.state === 'complete' ? 'reviewed' : 'mapped, review not finished',
    mapRunId: run.runId,
    commit: run.commitSha,
    scannedAt: run.updatedAt,
    openIssues: openIssuesAt(conn, now),
  });
}

const publishedMap = (conn: Reader) => conn.prepare(ARCH_RUN).get() as { runId: string | null; commitSha: string | null; state: string; updatedAt: number } | undefined;
const publishedRevisionKey = (conn: Reader) => {
  const run = publishedMap(conn);
  return run?.commitSha ? { runId: run.runId, commitSha: run.commitSha, completed: run.state === 'complete' } : null;
};
/** An ignored finding counts again from the moment its expiry runs out. */
const openIssuesAt = (conn: Reader, now: number) => Number((conn.prepare(ARCH_OPEN_ISSUES).get(now) as { n: number }).n);

async function recordsOf(conn: SqlConnection, recordsDir: string, kind: 'report' | 'design'): Promise<Row[]> {
  const found = await recentRecords(conn, recordsDir, kind, 3);
  return found.map(({ path, mtimeMs }) => ({ title: short(recordTitleOf(path)), path, modifiedAt: mtimeMs }));
}

const fits = (snapshot: object): boolean => Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= SNAPSHOT_MAX_BYTES;

/** `snapshot` with its bulkiest list naming one item fewer, or null once no list names any. */
function shortened<T extends object>(snapshot: T): T | null {
  let bulkiest: { key: keyof typeof READ; list: Listing; bytes: number } | undefined;
  for (const [key, value] of Object.entries(snapshot) as [string, unknown][]) {
    if (!Object.hasOwn(READ, key) || (value as Listing).newest.length === 0) continue;
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (bytes > (bulkiest?.bytes ?? 0)) bulkiest = { key: key as keyof typeof READ, list: value as Listing, bytes };
  }
  if (!bulkiest) return null;
  const { key, list } = bulkiest;
  return { ...snapshot, [key]: listing(key, list.total, list.newest.slice(0, -1)) };
}

/** `snapshot` within its byte budget: descriptive texts are cut first, then fewer items are named. Totals stay exact. */
function fitted<T extends object>(snapshot: T): T {
  if (fits(snapshot)) return snapshot;
  let cut = snapshot;
  for (const bytes of TIGHTER_BYTES) {
    cut = JSON.parse(JSON.stringify(snapshot, (key, value: unknown) =>
      (typeof value === 'string' && DESCRIPTIVE.has(key) ? clip(value, bytes) : value))) as T;
    if (fits(cut)) return cut;
  }
  for (let next = shortened(cut); next && !fits(cut); next = shortened(cut)) cut = next;
  return cut;
}

/** The facts read from the database alone: all of Part A but the architecture review and the saved records. */
function storedFacts(conn: Reader, sessionId: string) {
  const shipped = conn.prepare(LAST_SHIPPED).get() as Row | undefined;
  const { unread } = conn.prepare(UNREAD).get(sessionId) as { unread: number };
  return {
    previousChat: {
      sessionId,
      search: `Read or search it with chat_history, previousSessionId ${sessionId}.`,
      unreadReplies: (conn.prepare(UNREAD_REPLIES).get(sessionId) as { unread: number }).unread === 1,
      unreadReports: unread,
    },
    ...slicesOf(conn),
    awaitingRelease: awaitingOf(conn),
    openReleases: releasesOf(conn),
    lastShipment: shipped ? said({ ...shipped, title: short(shipped['title']) }) : null,
    activeRuns: runsOf(conn),
    pendingDecisions: counted('pendingDecisions', rows(conn, DECISIONS, sessionId), (row) => ({ ...row, objective: short(row['objective'], NOTE_BYTES) })),
    backgroundWork: observedOf(conn, sessionId),
    reminders: counted('reminders', rows(conn, REMINDERS, sessionId), (row) => said({ ...row, note: short(row['note'], NOTE_BYTES) })),
  };
}

/**
 * Changes whenever what `handoverSnapshot` would tell does, but for a review's progress. Synchronous, so the cutover can
 * check inside its transaction that the facts it commits are still true.
 */
export function snapshotRevision(conn: Reader, sessionId: string, now: number): string {
  return JSON.stringify([
    storedFacts(conn, sessionId),
    isArchitectureEnabled(conn),
    publishedRevisionKey(conn),
    conn.prepare(ARCH_ISSUE_REV).get(),
    openIssuesAt(conn, now),
    conn.prepare(RECORD_REVISION).all('report'), conn.prepare(RECORD_REVISION).all('design'),
  ]);
}

/**
 * The live facts chat `sessionId` hands to its successor, within their byte budget however busy the project is; a record
 * index that cannot be read rejects. The database is read in one turn of the event loop.
 */
export async function handoverSnapshot(conn: SqlConnection, recordsDir: string, sessionId: string, now: number) {
  const latestReports = await recordsOf(conn, recordsDir, 'report');
  const latestDesigns = await recordsOf(conn, recordsDir, 'design');
  return fitted({ ...storedFacts(conn, sessionId), architecture: architectureOf(conn, now), latestReports, latestDesigns });
}

/** The canonical brief: what the successor is shown and prompted with, byte for byte. */
export function handoverEnvelope(brief: {
  readonly from: string;
  readonly to: string;
  readonly capturedAt: number;
  readonly sourceOrdinal: number;
  readonly snapshot: Awaited<ReturnType<typeof handoverSnapshot>>;
  readonly conversation: Readonly<Record<string, string>>;
}): string {
  const text = JSON.stringify({ version: 1, ...brief });
  if (Buffer.byteLength(text, 'utf8') > ENVELOPE_MAX_BYTES) throw new HandoverTooLargeError();
  return text;
}
