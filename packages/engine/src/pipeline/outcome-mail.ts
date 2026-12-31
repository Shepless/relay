// Which slice outcomes reach Lead: holds and quick tasks' successes at once; a milestone slice's success stays quiet until
// its milestone or a batch ends. Every function runs inside the transaction that changes the slice, so the change and its
// note commit or roll back together.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import type { Outcome } from './fsm';
import { captureMail, keepMail } from './mail';

/** A slice as its outcome is reported. */
export interface OutcomeRow {
  readonly title: string;
  readonly code: string | null;
  readonly message: string | null;
  readonly holdSince: number | null;
  readonly runId: string | null;
  readonly milestoneId: string | null;
  readonly landedTo: string | null;
  /** The Lead that owns the run or queued the slice: who hears of a hold. */
  readonly leadSessionId: string | null;
  /** The Lead that queued it; null for the owner's own builds, whose successes no Lead hears of. */
  readonly queuedBy: string | null;
  readonly runCreatedAt: number | null;
}

type Blobs = Pick<BlobStore, 'put'> | undefined;

/** Names one hold or completion of a slice, so it is mailed once. */
function sliceEventKey(sliceId: string, row: OutcomeRow, outcome: Outcome): string {
  return outcome === 'completed' ? `slice-completed:${sliceId}:${row.runId ?? ''}` : `slice-held:${sliceId}:${row.code}:${row.holdSince ?? 0}`;
}

/** The batch slice `s` was last queued in. */
const BATCH = "(SELECT e.data_json ->> '$.batch' FROM pipeline_events AS e WHERE e.slice_id = s.id AND e.kind = 'queued' ORDER BY e.id DESC LIMIT 1)";
/**
 * A chat's slices still moving: building, or queued with nothing they wait on (however indirectly) held or put back. A
 * quota hold lifts by itself, so it stops nothing. Seeks live slices only, so it costs the same however long the chat is.
 */
const MOVING = `SELECT s.id, ${BATCH} AS batch FROM slices AS s INDEXED BY slices_active
  WHERE s.state IN ('queued', 'active') AND s.queued_by_session_id = ? AND coalesce(s.hold_code, 'quota') = 'quota'
    AND (s.state = 'active' OR NOT EXISTS (
      WITH RECURSIVE waits (id) AS (
        SELECT depends_on_id FROM slice_dependencies WHERE slice_id = s.id
        UNION SELECT d.depends_on_id FROM waits AS w JOIN slices AS o ON o.id = w.id JOIN slice_dependencies AS d ON d.slice_id = o.id
          WHERE o.state NOT IN ('completed', 'released'))
      SELECT 1 FROM waits AS w JOIN slices AS o ON o.id = w.id
        WHERE o.state = 'planned' OR (o.state NOT IN ('completed', 'released') AND coalesce(o.hold_code, 'quota') <> 'quota')))`;
/** The batch of slice `?1`, when chat `?2` queued it. */
const BATCH_OF = `SELECT ${BATCH} AS batch FROM slices AS s WHERE s.id = ?1 AND s.queued_by_session_id = ?2`;
const MEMBERS = `SELECT s.milestone_id AS milestoneId, s.state, s.hold_code AS hold FROM slices AS s WHERE s.queued_by_session_id = ? AND ${BATCH} = ?`;
/** Moves chat `?2`'s slices of the batches `?3` (a JSON array) into batch `?1`. */
const JOIN_BATCHES = `UPDATE pipeline_events SET data_json = json_set(data_json, '$.batch', ?1)
  WHERE id IN (SELECT (SELECT max(e.id) FROM pipeline_events AS e WHERE e.slice_id = s.id AND e.kind = 'queued') FROM slices AS s WHERE s.queued_by_session_id = ?2)
    AND data_json ->> '$.batch' IN (SELECT value FROM json_each(?3))`;
const NEXT_BATCH = 'SELECT coalesce(max(id), 0) + 1 AS n FROM pipeline_events';
const UNFINISHED_SIBLING = "SELECT 1 FROM slices WHERE milestone_id = ? AND state IN ('planned', 'queued', 'active') LIMIT 1";
const DELIVERY = `SELECT m.title, m.branch_name AS branch, count(*) AS done,
    count(*) FILTER (WHERE s.pr_state = 'open') AS openPrs,
    count(*) FILTER (WHERE s.pr_state = 'closed') AS closedPrs,
    count(*) FILTER (WHERE s.pr_state IS NULL AND s.landed_branch = m.branch_name) AS onBranch,
    count(s.landed_branch) AS landed
  FROM milestones AS m JOIN slices AS s ON s.milestone_id = m.id
  WHERE m.id = ? AND s.state IN ('completed', 'released')`;
const PUT_ASIDE = 'SELECT title, queued_by_session_id AS queuedBy FROM slices WHERE id = ?';

interface Moving {
  readonly id: string;
  readonly batch: number | null;
}

interface BatchSummary { batch: number; text: string }

interface Member {
  readonly milestoneId: string | null;
  readonly state: string;
  readonly hold: string | null;
}

const movingOf = (conn: SqlConnection, sessionId: string): Moving[] => conn.prepare(MOVING).all(sessionId) as unknown as Moving[];
const batchesOf = (slices: readonly Moving[]): number[] => [...new Set(slices.flatMap(({ batch }) => (batch === null ? [] : [batch])))];

/** The batch a slice queued by `sessionId` now joins: the one still moving, else a new one. Read before the slice is queued. */
export function batchFor(conn: SqlConnection, sessionId: string): number {
  const moving = batchesOf(movingOf(conn, sessionId));
  return moving.length > 0 ? Math.max(...moving) : (conn.prepare(NEXT_BATCH).get() as { n: number }).n;
}

/**
 * Settles `sliceId` in its batch: the batch's closing summary once nothing of the chat's is moving; null before then, and
 * for a batch of one slice or of standalone tasks only, which have no news beyond their own.
 * A retried or unblocked slice can move beside a newer batch. Batches found moving together become one, so whichever
 * slice ends last closes them all.
 */
function batchSummary(conn: SqlConnection, sessionId: string, sliceId: string): BatchSummary | null {
  const batch = (conn.prepare(BATCH_OF).get(sliceId, sessionId) as { batch: number | null } | undefined)?.batch ?? null;
  if (batch === null) return null;
  const moving = movingOf(conn, sessionId);
  if (moving.length > 0) {
    const together = batchesOf([{ id: sliceId, batch }, ...moving]);
    if (together.length > 1) conn.prepare(JOIN_BATCHES).run(Math.max(...together), sessionId, JSON.stringify(together));
    return null;
  }
  const mine = conn.prepare(MEMBERS).all(sessionId, batch) as unknown as Member[];
  if (mine.length < 2 || mine.every((each) => each.milestoneId === null)) return null;
  const done = mine.filter((each) => each.state === 'completed' || each.state === 'released').length;
  const putBack = mine.filter((each) => each.state === 'planned' && each.hold === null).length;
  return { batch, text: `Your queued batch has finished: ${done} done, ${mine.length - done - putBack} held, ${putBack} put back.` };
}

interface Delivery {
  readonly title: string;
  readonly branch: string | null;
  readonly done: number;
  readonly openPrs: number;
  readonly closedPrs: number;
  readonly onBranch: number;
  readonly landed: number;
}

/** Where a finished milestone's work is; finished is not the same as on the target branch. */
function deliveryOf({ branch, openPrs, closedPrs, onBranch, landed }: Delivery): string {
  const pending = [
    openPrs > 0 ? `${openPrs} pull request(s) still open` : null,
    closedPrs > 0 ? `${closedPrs} pull request(s) closed without merging` : null,
    onBranch > 0 ? `work on the milestone branch ${branch}, not yet on the target branch` : null,
  ].filter((part) => part !== null);
  if (pending.length > 0) return `, with ${pending.join(' and ')}`;
  return landed > 0 ? ', merged into the target branch' : '';
}

/** The note that `milestoneId` has no slice left to do; null while it has. */
function milestoneNote(conn: SqlConnection, milestoneId: string): string | null {
  if (conn.prepare(UNFINISHED_SIBLING).get(milestoneId)) return null;
  const delivery = conn.prepare(DELIVERY).get(milestoneId) as unknown as Delivery;
  return `Milestone "${delivery.title}" is complete: ${delivery.done} slice(s) done${deliveryOf(delivery)}.`;
}

const formatElapsed = (ms: number): string => {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const rem = sec % 60;
  return rem === 0 ? `${Math.floor(sec / 60)}m` : `${Math.floor(sec / 60)}m ${rem}s`;
};

function outcomeNote(row: OutcomeRow, outcome: Outcome, at: number): string {
  const elapsed = formatElapsed(row.runCreatedAt === null ? 0 : at - row.runCreatedAt);
  if (outcome === 'completed') {
    return `Slice "${row.title}" completed in ${elapsed}${row.landedTo ? ` (commit ${row.landedTo})` : ''}.`;
  }
  const label = row.code === 'escalation_exhausted' ? 'failed (held)' : 'held';
  return `Slice "${row.title}" ${label} after ${elapsed}: ${row.message ?? row.code ?? 'held'}`;
}

/** The note `outcome` sends and to whom; null when it is routine, or no Lead is to hear of it. */
function noteOf(conn: SqlConnection, sliceId: string, row: OutcomeRow, outcome: Outcome, at: number): { to: string; body: string; milestone: string | null; summary: BatchSummary | null } | null {
  const to = outcome === 'held' ? row.leadSessionId : row.queuedBy;
  if (to === null) return null;
  const summary = batchSummary(conn, to, sliceId);
  const milestone = outcome === 'completed' && row.milestoneId !== null ? milestoneNote(conn, row.milestoneId) : null;
  // A milestone slice's success waits for its milestone or batch; a quick task's is news at once.
  if (outcome === 'completed' && row.milestoneId !== null && milestone === null && summary === null) return null;
  return { to, milestone, summary, body: [outcomeNote(row, outcome, at), milestone, summary?.text].filter(Boolean).join('\n') };
}

/** Keeps the Lead note `sliceId`'s outcome calls for, if any, and answers the chat to wake once that committed. */
export function mailOutcome(conn: SqlConnection, sliceId: string, row: OutcomeRow, outcome: Outcome, at: number, blobs: Blobs): string | null {
  const note = noteOf(conn, sliceId, row, outcome, at);
  if (!note) return null;
  const mail = { to: note.to, body: note.body, at, eventKey: sliceEventKey(sliceId, row, outcome) };
  const mailed = note.milestone !== null
    ? captureMail(conn, { kind: 'milestone.completed' }, row.milestoneId!, mail, blobs)
    : note.summary !== null
      ? captureMail(conn, { kind: 'batch.completed' }, sliceId, mail, blobs)
      : outcome === 'completed'
        ? captureMail(conn, { kind: 'slice.completed', scope: 'standalone_quick' }, sliceId, mail, blobs)
        : keepMail(conn, { ...mail, runId: row.runId, from: null, kind: 'report' }, blobs);
  return mailed === null ? null : note.to;
}

/**
 * Runs `move`, which takes `sliceId` off the work under way as `how` says, with no outcome note of its own. When that was
 * the last moving slice of a Lead's batch, keeps the batch's closing summary and answers the chat to wake once that committed.
 */
export function mailIfBatchEnds(
  conn: SqlConnection, sliceId: string, how: 'put back' | 'stopped', at: number, blobs: Blobs, move: () => void,
): string | null {
  const { title, queuedBy } = (conn.prepare(PUT_ASIDE).get(sliceId) ?? { title: '', queuedBy: null }) as { title: string; queuedBy: string | null };
  const wasMoving = queuedBy !== null && movingOf(conn, queuedBy).some(({ id }) => id === sliceId);
  move();
  const summary = wasMoving ? batchSummary(conn, queuedBy, sliceId) : null;
  if (queuedBy === null || summary === null) return null;
  captureMail(conn, { kind: 'batch.completed' }, sliceId, { eventKey: `batch:${summary.batch}:${how}`, to: queuedBy, body: `Slice "${title}" was ${how}.\n${summary.text}`, at }, blobs);
  return queuedBy;
}
