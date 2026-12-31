import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { primaryLead } from '../views/primary-lead';
import { captureMail } from './mail';

// A prerequisite can pause or restart a different origin's queue without a move on its dependents.
const AFFECTED = `WITH RECURSIVE roots(id) AS (SELECT value FROM json_each(?)), affected(id) AS (
  SELECT id FROM roots
  UNION SELECT d.slice_id FROM affected a JOIN slice_dependencies d ON d.depends_on_id = a.id
    JOIN slices child ON child.id = d.slice_id WHERE child.state = 'queued'
)`;
const BLOCKER = `WITH RECURSIVE waits(id) AS (
      SELECT depends_on_id FROM slice_dependencies WHERE slice_id = s.id
      UNION SELECT d.depends_on_id FROM waits w JOIN slices o ON o.id = w.id
        JOIN slice_dependencies d ON d.slice_id = o.id WHERE o.state NOT IN ('completed','released'))
    SELECT 'Waiting on ' || o.title || ' (' || o.id || '): ' || coalesce(o.hold_message, 'not queued')
    FROM waits w JOIN slices o ON o.id = w.id
      WHERE o.state = 'planned' OR (o.state NOT IN ('completed','released') AND coalesce(o.hold_code,'quota') <> 'quota')
    ORDER BY o.id LIMIT 1`;
const MOVING = `s.state IN ('queued','active') AND coalesce(s.hold_code, 'quota') = 'quota'
  AND (s.state = 'active' OR NOT EXISTS (${BLOCKER}))`;

/** Join after queue attribution. A closed wave has no remaining IDs, even on held slices.
 * A queue waiting on a planned prerequisite can join when the prerequisite starts. */
export function joinBatches(conn: SqlConnection, ids: readonly string[], at: number, event: 'queued' | 'resume'): void {
  conn.prepare(`${AFFECTED}, candidates AS MATERIALIZED (
    SELECT s.id, s.queued_by_session_id AS origin, ${MOVING} AS moving
    FROM affected a JOIN slices s ON s.id = a.id WHERE s.batch_id IS NULL AND s.state IN ('queued','active')
  ), waves AS MATERIALIZED (
    SELECT origin, coalesce((SELECT batch_id FROM slices INDEXED BY slices_batch_origin
      WHERE queued_by_session_id IS origin AND batch_id IS NOT NULL LIMIT 1),
      CASE WHEN max(moving) THEN ? || ':' || lower(hex(randomblob(16))) END) AS batch
    FROM candidates GROUP BY origin
  )
  UPDATE slices SET batch_id = waves.batch FROM candidates c JOIN waves ON waves.origin IS c.origin
    WHERE slices.id = c.id AND waves.batch IS NOT NULL
      AND (c.moving OR (? = 'queued' AND c.id IN (SELECT id FROM roots)))`).run(JSON.stringify(ids), String(at), event);
}

const UNFINISHED_SIBLING = "SELECT 1 FROM slices WHERE milestone_id = ? AND state IN ('planned', 'queued', 'active') LIMIT 1";
const DELIVERY = `SELECT m.title, m.branch_name AS branch, count(*) AS done,
    count(*) FILTER (WHERE s.pr_state = 'open') AS openPrs,
    count(*) FILTER (WHERE s.pr_state = 'closed') AS closedPrs,
    count(*) FILTER (WHERE s.pr_state IS NULL AND s.landed_branch = m.branch_name) AS onBranch,
    count(s.landed_branch) AS landed
  FROM milestones AS m JOIN slices AS s ON s.milestone_id = m.id
  WHERE m.id = ? AND s.state IN ('completed', 'released')`;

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

interface Member {
  id: string;
  title: string;
  state: string;
  reason: string | null;
  pr: string | null;
  branch: string | null;
}

function pendingDelivery(pr: string | null, branch: string | null = null): string | null {
  if (pr === 'open') return 'Pull request still open';
  if (pr === 'closed') return 'Pull request closed without merging';
  return !pr && branch ? `Still on the milestone branch ${branch}` : null;
}

function closeBatch(conn: SqlConnection, batch: string, at: number): string | null {
  if (conn.prepare(`SELECT 1 FROM slices s WHERE s.batch_id = ? AND ${MOVING} LIMIT 1`).get(batch)) return null;
  // The timestamp travels with the ID across joins and restarts. Restored pre-upgrade IDs lack it.
  const timestamp = /^(\d+):/.exec(batch)?.[1];
  const start = timestamp === undefined
    ? Number(conn.prepare(`SELECT min((SELECT at FROM pipeline_events WHERE slice_id = s.id AND kind = 'queued'
        ORDER BY id DESC LIMIT 1)) AS started FROM slices s WHERE batch_id = ?`).get(batch)?.started ?? at)
    : Number(timestamp);
  const members = conn.prepare(`SELECT s.id, s.title, s.state, s.pr_state AS pr,
      coalesce(s.hold_message, CASE WHEN s.state = 'queued' THEN (${BLOCKER}) END) AS reason,
      CASE WHEN s.landed_branch = m.branch_name THEN m.branch_name END AS branch
    FROM slices s LEFT JOIN milestones m ON m.id = s.milestone_id WHERE s.batch_id = ? ORDER BY s.queued_seq, s.id`)
    .all(batch) as unknown as Member[];
  conn.prepare('UPDATE slices SET batch_id = NULL WHERE batch_id = ?').run(batch);
  if (members.length < 2) return null;
  return batchSummary(members, at - start);
}

function batchSummary(members: readonly Member[], elapsed: number): string {
  let done = 0;
  let putBack = 0;
  const details: string[] = [];
  for (const member of members) {
    if (member.state === 'completed' || member.state === 'released') {
      done++;
      const pending = pendingDelivery(member.pr, member.branch);
      if (pending) details.push(`${member.title} (${member.id}): ${pending}`);
    } else if (member.state === 'planned' && !member.reason) putBack++;
    else details.push(`Held: ${member.title} (${member.id}): ${member.reason ?? 'Waiting on a blocked dependency'}`);
  }
  return [`Your queued batch has finished in ${formatElapsed(elapsed)}: ${done} done, ${members.length - done - putBack} held, ${putBack} put back.`, ...details].join('\n');
}

interface Completion {
  title: string;
  batch: string | null;
  milestoneId: string | null;
  runId: string;
  started: number;
  landedTo: string | null;
  pr: string | null;
}

function standaloneQuickNote(conn: SqlConnection, sliceId: string, row: Completion, completed: string): string | null {
  // Closing a single-member batch clears its ID, so check membership after closeBatch.
  if (row.milestoneId || conn.prepare('SELECT 1 FROM slices WHERE id = ? AND batch_id IS NOT NULL').get(sliceId)) return null;
  const pending = pendingDelivery(row.pr);
  return pending ? `${completed} ${pending}.` : completed;
}

/** Freeze the result with the move. Only outbox settlement can wake the current primary Lead. */
export function recordOutcome(
  conn: SqlConnection, sliceId: string, outcome: 'held' | 'completed' | 'put back', at: number, blobs?: Pick<BlobStore, 'put'>,
): void {
  const mail = (body: string, eventKey: string) => ({ body, eventKey, at, to: primaryLead(conn, () => at) });
  if (outcome !== 'completed') {
    const batches = conn.prepare(`${AFFECTED} SELECT DISTINCT s.batch_id AS batch FROM affected a
      JOIN slices s ON s.id = a.id WHERE s.batch_id IS NOT NULL`).all(JSON.stringify([sliceId])) as { batch: string }[];
    for (const { batch } of batches) {
      const summary = closeBatch(conn, batch, at);
      if (summary) captureMail(conn, { kind: 'batch.completed' }, batch, mail(summary, batch), blobs);
    }
    return;
  }

  // Completion can unblock a queue, but only the completing slice's own batch can finish.
  const row = conn.prepare(`SELECT s.title, s.batch_id AS batch, s.milestone_id AS milestoneId,
      r.id AS runId, r.created_at AS started, s.landed_to AS landedTo, s.pr_state AS pr
    FROM slices s JOIN pipeline_runtime p ON p.slice_id = s.id JOIN runs r ON r.id = p.run_id WHERE s.id = ?`)
    .get(sliceId) as unknown as Completion;
  const summary = row.batch ? closeBatch(conn, row.batch, at) : null;
  const milestone = row.milestoneId ? milestoneNote(conn, row.milestoneId) : null;
  const completed = `Slice "${row.title}" completed in ${formatElapsed(at - row.started)}${row.landedTo ? ` (commit ${row.landedTo})` : ''}.`;
  if (milestone && row.milestoneId) {
    const body = [completed, milestone, summary].filter(Boolean).join('\n');
    captureMail(conn, { kind: 'milestone.completed' }, row.milestoneId, mail(body, row.runId), blobs);
  } else if (summary && row.batch) {
    captureMail(conn, { kind: 'batch.completed' }, row.batch, mail(`${completed}\n${summary}`, row.batch), blobs);
  } else {
    const body = standaloneQuickNote(conn, sliceId, row, completed);
    if (body) captureMail(conn, { kind: 'slice.completed', scope: 'standalone_quick' }, sliceId, mail(body, row.runId), blobs);
  }
}
