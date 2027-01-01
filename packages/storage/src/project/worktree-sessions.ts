// Pairing workspaces as `worktree_sessions` keeps them. Recovery sweeps a pairing folder only when its row says it was discarded.
import type { SqlConnection } from '../migrations/runner';

const INSERT = `INSERT INTO worktree_sessions (session_id, milestone_id, slice_id, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (session_id) DO UPDATE SET milestone_id = excluded.milestone_id, slice_id = excluded.slice_id,
    created_at = excluded.created_at, discarded_at = NULL`;
/** True when the chat in `sessionColumn` is a pairing conversation: the one rule that keeps it apart from Lead, through the table's primary key. */
export function pairedSessionSql(sessionColumn: string): string {
  return `EXISTS (SELECT 1 FROM worktree_sessions AS w WHERE w.session_id = ${sessionColumn})`;
}

/** True when the chat in `sessionColumn` is a pairing conversation that is read-only for good: its workspace was thrown away or handed to review and merge
 * (`handed_off_at` is stamped as its slice first leaves `planned`). Nobody may write to it, and no mail may wake it. */
export function pairingLockedSql(sessionColumn: string): string {
  return `EXISTS (SELECT 1 FROM worktree_sessions AS locked WHERE locked.session_id = ${sessionColumn}
    AND (locked.discarded_at IS NOT NULL OR locked.handed_off_at IS NOT NULL))`;
}

/** True when the chat in `sessionColumn` may not run now: read-only for good, or handed to Lead until the owner unlocks it. Nobody may write to it and no mail
 * may wake it meanwhile, but mail for one only handed to Lead is still kept, to be delivered once unlocked. */
export function pairingLockedNowSql(sessionColumn: string): string {
  return `(${pairingLockedSql(sessionColumn)} OR EXISTS (SELECT 1 FROM worktree_sessions AS held WHERE held.session_id = ${sessionColumn}
    AND held.locked_for_lead_at IS NOT NULL))`;
}

const DISCARD = 'UPDATE worktree_sessions SET discarded_at = ? WHERE session_id = ? AND discarded_at IS NULL';
const DISCARDED = 'SELECT 1 FROM worktree_sessions WHERE session_id = ? AND discarded_at IS NOT NULL';

/** Records a pairing workspace for `sessionId` (a repeat, after a failed or discarded one, starts it afresh with the new link); the conversation must exist, and a slice can have only one workspace. Runs inside the caller's transaction (which `changed` requires). */
export function registerWorktreeSession(
  conn: Pick<SqlConnection, 'prepare' | 'changed'>,
  link: { readonly sessionId: string; readonly milestoneId?: string; readonly sliceId?: string },
  at: number,
): void {
  conn.prepare(INSERT).run(link.sessionId, link.milestoneId ?? null, link.sliceId ?? null, at);
  conn.changed('worktree_sessions', link.sessionId);
}

/** Marks the workspace as thrown away on purpose, the only thing that lets recovery delete its folder. Runs inside the caller's transaction. */
export function discardWorktreeSession(conn: Pick<SqlConnection, 'prepare' | 'changed'>, sessionId: string, at: number): void {
  conn.prepare(DISCARD).run(at, sessionId);
  conn.changed('worktree_sessions', sessionId);
}

export function isWorktreeSessionDiscarded(conn: Pick<SqlConnection, 'prepare'>, sessionId: string): boolean {
  return conn.prepare(DISCARDED).get(sessionId) !== undefined;
}
