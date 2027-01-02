// Delivery of a handed-off pairing workspace: the slice's run takes over the checkout the owner already built in
// (`worktree_sessions` links it to the slice), skips the build step, and only repairs; it never makes a fresh copy.
import type { Workflow } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { messageOf, payloadOf, type ReadBlob } from '../views/chat-items';
import type { UnifiedHold } from './fsm';

const SESSION_OF = 'SELECT session_id AS sessionId FROM worktree_sessions WHERE slice_id = ? AND discarded_at IS NULL';
// Free unless an open run holds it: a crash between a put-back's commit and its detach leaves it on an ended run, which no longer owns it.
const FREE = '(w.run_id IS NULL OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = w.run_id AND r.ended_at IS NULL))';
const LIVE_COPY = `SELECT ${FREE} AS free FROM worktrees w WHERE w.id = ? AND w.removed_at IS NULL AND w.state = 'ready'`;
const ATTACH = `UPDATE worktrees AS w SET run_id = ? WHERE w.id = ? AND w.removed_at IS NULL AND ${FREE}`;
/** How many of the newest messages are looked at. */
const MESSAGES_MAX = 100;
// A long message is kept in `blobs/` with no inline payload, so its source is only known once read.
const OWNER_MESSAGES = `SELECT i.payload_json AS payload, b.hash AS hash FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE i.session_id = ? AND i.kind = 'user_message' AND i.hidden = 0 AND coalesce(json_extract(i.payload_json, '$.source'), 'owner') = 'owner'
  ORDER BY i.id DESC LIMIT ${MESSAGES_MAX + 1}`;

/** How much of the pairing conversation a reviewer is shown: the newest messages that fit, so a long session never swells the prompt. */
const MESSAGES_MAX_CHARS = 6000;

export interface PairedWork {
  readonly sessionId: string;
  /** The workspace's worktree id when it is still there to deliver from. */
  readonly worktreeId: string | null;
  /** False while another open run still holds the workspace. */
  readonly free: boolean;
}

/** The pairing workspace handed off for `sliceId`, or null when the slice was not paired. */
export function pairedWorkOf(conn: SqlConnection, sliceId: string): PairedWork | null {
  const row = conn.prepare(SESSION_OF).get(sliceId) as { sessionId: string } | undefined;
  if (!row) return null;
  const worktreeId = `pair-${row.sessionId}`;
  const live = conn.prepare(LIVE_COPY).get(worktreeId) as { free: number } | undefined;
  return { sessionId: row.sessionId, worktreeId: live ? worktreeId : null, free: live?.free === 1 };
}

/** The workflow a paired slice runs: already built, so no build step, and only repairs (a replan would wipe the checkout). */
export function pairedWorkflow(workflow: Workflow): Workflow {
  return {
    ...workflow,
    onFailure: workflow.onFailure === 'repair_then_replan' ? 'repair_only' : workflow.onFailure,
    steps: workflow.steps.map((step) => (step.step_type === 'agent' ? { ...step, enabled: false } : step)),
  };
}

/** Why a paired slice cannot run: its workspace is gone, and Relay never builds an empty one in its place. */
export const missingWorkspaceHold = (): UnifiedHold =>
  ({ code: 'owner_requested', reason: 'The pairing workspace this work was handed off from is missing. Restore it, or put the work back and start again.' });

/** Why a paired slice waits: an earlier run of it still holds its workspace. */
export const busyWorkspaceHold = (): UnifiedHold =>
  ({ code: 'owner_requested', reason: 'The pairing workspace this work was handed off from is still in use by an earlier run. Stop that run, then try again.' });

/** Gives the run the workspace; false when it is no longer free to take. */
export function attachPaired(conn: SqlConnection, worktreeId: string, runId: string): boolean {
  const attached = Number(conn.prepare(ATTACH).run(runId, worktreeId).changes) > 0;
  if (attached) conn.changed('worktrees', worktreeId);
  return attached;
}

/** What the owner typed to the agent while pairing, oldest first, for the reviewer; '' when nothing was said. */
export function pairingMessages(conn: SqlConnection, readBlob: ReadBlob, sessionId: string): string {
  const rows = conn.prepare(OWNER_MESSAGES).all(sessionId) as { payload: string | null; hash: string | null }[];
  const kept: string[] = [];
  let size = 0;
  let left = rows.length > MESSAGES_MAX;
  for (const { payload, hash } of rows.slice(0, MESSAGES_MAX)) {
    const raw = hash === null ? payload : readBlob(hash);
    if ((payloadOf(raw).source ?? 'owner') !== 'owner') continue;
    const text = messageOf(raw).text.trim();
    if (text === '') continue;
    const shown = Math.min(text.length, MESSAGES_MAX_CHARS);
    if (size + shown > MESSAGES_MAX_CHARS) {
      left = true;
      break;
    }
    kept.unshift(shown < text.length ? `${text.slice(0, shown)}\n[cut: showing ${shown} of ${text.length} characters]` : text);
    size += shown;
  }
  if (kept.length === 0) return '';
  const heading = `What the owner asked for while pairing on this work${left ? ' (older messages are not shown)' : ''}:`;
  return `${heading}\n${kept.map((text) => `> ${text.replace(/\n/g, '\n> ')}`).join('\n')}`;
}
