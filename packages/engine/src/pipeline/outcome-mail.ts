// Which slice outcomes reach Lead: holds at once; routine successes stay quiet until a milestone or a batch ends. Every
// function runs inside the transaction that changes the slice, so the change and its note commit or roll back together.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import type { Outcome } from './fsm';
import { keepMail } from './mail';
import { sliceEventKey, type SliceOutcome } from './notify-events';

/** A slice as its outcome is reported. */
export interface OutcomeRow extends Omit<SliceOutcome, 'sliceId'> {
  readonly milestoneId: string | null;
  readonly landedTo: string | null;
  /** The Lead that owns the run or queued the slice: who hears of a hold. */
  readonly leadSessionId: string | null;
  /** The Lead that queued it; null for the owner's own builds, whose successes no Lead hears of. */
  readonly queuedBy: string | null;
  readonly runCreatedAt: number | null;
}

type Blobs = Pick<BlobStore, 'put'> | undefined;

/**
 * A chat's slices (`slices_queued_by`): the batch each was last queued in, and whether it is still moving: building, or
 * queued with nothing it waits on (however indirectly) held or put back. A quota hold lifts by itself, so it stops nothing.
 */
const MEMBERS = `SELECT s.id, s.milestone_id AS milestoneId, s.state, s.hold_code AS hold,
    (SELECT e.data_json ->> '$.batch' FROM pipeline_events AS e WHERE e.slice_id = s.id AND e.kind = 'queued' ORDER BY e.id DESC LIMIT 1) AS batch,
    s.state IN ('queued', 'active') AND coalesce(s.hold_code, 'quota') = 'quota' AND (s.state = 'active' OR NOT EXISTS (
      WITH RECURSIVE waits (id) AS (
        SELECT depends_on_id FROM slice_dependencies WHERE slice_id = s.id
        UNION SELECT d.depends_on_id FROM waits AS w JOIN slices AS o ON o.id = w.id JOIN slice_dependencies AS d ON d.slice_id = o.id
          WHERE o.state NOT IN ('completed', 'released'))
      SELECT 1 FROM waits AS w JOIN slices AS o ON o.id = w.id
        WHERE o.state = 'planned' OR (o.state NOT IN ('completed', 'released') AND coalesce(o.hold_code, 'quota') <> 'quota'))) AS moving
  FROM slices AS s WHERE s.queued_by_session_id = ?`;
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

interface Member {
  readonly id: string;
  readonly milestoneId: string | null;
  readonly state: string;
  readonly hold: string | null;
  readonly batch: number | null;
  readonly moving: number;
}

const membersOf = (conn: SqlConnection, sessionId: string): Member[] => conn.prepare(MEMBERS).all(sessionId) as unknown as Member[];

/** The batch a slice queued by `sessionId` now joins: the one still moving, else a new one. Read before the slice is queued. */
export function batchFor(conn: SqlConnection, sessionId: string): number {
  const moving = membersOf(conn, sessionId).flatMap((each) => (each.moving && each.batch !== null ? [each.batch] : []));
  return moving.length > 0 ? Math.max(...moving) : (conn.prepare(NEXT_BATCH).get() as { n: number }).n;
}

/**
 * The closing summary of `sliceId`'s batch once nothing of the chat's is moving; null before then, and for a batch of one
 * slice or of standalone tasks only, which have no news beyond their own.
 */
function batchSummary(conn: SqlConnection, sessionId: string, sliceId: string): string | null {
  const members = membersOf(conn, sessionId);
  if (members.some((each) => each.moving)) return null;
  const batch = members.find((each) => each.id === sliceId)?.batch ?? null;
  const mine = batch === null ? [] : members.filter((each) => each.batch === batch);
  if (mine.length < 2 || mine.every((each) => each.milestoneId === null)) return null;
  const done = mine.filter((each) => each.state === 'completed' || each.state === 'released').length;
  const putBack = mine.filter((each) => each.state === 'planned' && each.hold === null).length;
  return `Your queued batch has finished: ${done} done, ${mine.length - done - putBack} held, ${putBack} put back.`;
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
function noteOf(conn: SqlConnection, sliceId: string, row: OutcomeRow, outcome: Outcome, at: number): { to: string; body: string } | null {
  const to = outcome === 'held' ? row.leadSessionId : row.queuedBy;
  // A standalone task's success is never news to Lead by itself.
  if (to === null || (outcome === 'completed' && row.milestoneId === null)) return null;
  const milestone = outcome === 'completed' && row.milestoneId !== null ? milestoneNote(conn, row.milestoneId) : null;
  const summary = batchSummary(conn, to, sliceId);
  if (outcome === 'completed' && milestone === null && summary === null) return null;
  return { to, body: [outcomeNote(row, outcome, at), milestone, summary].filter((part) => part !== null).join('\n') };
}

/** Keeps the Lead note `sliceId`'s outcome calls for, if any, and answers the chat to wake once that committed. */
export function mailOutcome(conn: SqlConnection, sliceId: string, row: OutcomeRow, outcome: Outcome, at: number, blobs: Blobs): string | null {
  const note = noteOf(conn, sliceId, row, outcome, at);
  if (!note) return null;
  const mailed = keepMail(conn, {
    runId: row.runId, from: null, to: note.to, kind: 'report', body: note.body, at, eventKey: sliceEventKey({ ...row, sliceId }, outcome),
  }, blobs);
  return mailed === null ? null : note.to;
}

/**
 * Runs `move`, which puts `sliceId` back or unqueues it. When that took the last moving slice of a Lead's batch, keeps
 * the batch's closing summary and answers the chat to wake once that committed.
 */
export function mailIfBatchEnds(conn: SqlConnection, sliceId: string, at: number, blobs: Blobs, move: () => void): string | null {
  const { title, queuedBy } = (conn.prepare(PUT_ASIDE).get(sliceId) ?? { title: '', queuedBy: null }) as { title: string; queuedBy: string | null };
  const wasMoving = queuedBy !== null && membersOf(conn, queuedBy).some((each) => each.id === sliceId && each.moving);
  move();
  const summary = wasMoving ? batchSummary(conn, queuedBy, sliceId) : null;
  if (queuedBy === null || summary === null) return null;
  keepMail(conn, { runId: null, from: null, to: queuedBy, kind: 'report', body: `Slice "${title}" was put back.\n${summary}`, at }, blobs);
  return queuedBy;
}
