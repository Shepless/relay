// Delivery of a handed-off pairing workspace: the slice's run takes over the checkout the owner already built in
// (`worktree_sessions` links it to the slice), skips the build step, and only repairs; it never makes a fresh copy.
import type { Workflow } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { UnifiedHold } from './fsm';

const SESSION_OF = 'SELECT session_id AS sessionId FROM worktree_sessions WHERE slice_id = ? AND discarded_at IS NULL';
const LIVE_COPY = "SELECT 1 FROM worktrees WHERE id = ? AND removed_at IS NULL AND state = 'ready'";
const ATTACH = 'UPDATE worktrees SET run_id = ? WHERE id = ? AND run_id IS NULL AND removed_at IS NULL';
const OWNER_MESSAGES = `SELECT json_extract(payload_json, '$.text') AS text FROM items
  WHERE session_id = ? AND kind = 'user_message' AND hidden = 0 AND coalesce(json_extract(payload_json, '$.source'), 'owner') = 'owner'
  ORDER BY id DESC LIMIT 100`;

/** How much of the pairing conversation a reviewer is shown: the newest messages that fit, so a long session never swells the prompt. */
const MESSAGES_MAX_CHARS = 6000;

export interface PairedWork {
  readonly sessionId: string;
  /** The workspace's worktree id when it is still there to deliver from. */
  readonly worktreeId: string | null;
}

/** The pairing workspace handed off for `sliceId`, or null when the slice was not paired. */
export function pairedWorkOf(conn: SqlConnection, sliceId: string): PairedWork | null {
  const row = conn.prepare(SESSION_OF).get(sliceId) as { sessionId: string } | undefined;
  if (!row) return null;
  const worktreeId = `pair-${row.sessionId}`;
  return { sessionId: row.sessionId, worktreeId: conn.prepare(LIVE_COPY).get(worktreeId) ? worktreeId : null };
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

/** Gives the run the workspace; false when it is no longer free to take. */
export function attachPaired(conn: SqlConnection, worktreeId: string, runId: string): boolean {
  const attached = Number(conn.prepare(ATTACH).run(runId, worktreeId).changes) > 0;
  if (attached) conn.changed('worktrees', worktreeId);
  return attached;
}

/** What the owner typed to the agent while pairing, oldest first, for the reviewer; '' when nothing was said. */
export function pairingMessages(conn: SqlConnection, sessionId: string): string {
  const kept: string[] = [];
  let size = 0;
  for (const { text } of conn.prepare(OWNER_MESSAGES).all(sessionId) as { text: string | null }[]) {
    if (!text?.trim()) continue;
    const trimmed = text.trim().slice(0, MESSAGES_MAX_CHARS);
    if (size + trimmed.length > MESSAGES_MAX_CHARS) break;
    kept.unshift(trimmed);
    size += trimmed.length;
  }
  return kept.length === 0 ? '' : `What the owner asked for while pairing on this work:\n${kept.map((text) => `> ${text.replace(/\n/g, '\n> ')}`).join('\n')}`;
}
