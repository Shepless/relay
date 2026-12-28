// Where a pairing chat's reply runs: inside its workspace folder, under the build step's idle limit.
import type { SqlConnection } from '@relay-v3/storage';
import { DEFAULT_IDLE_TIMEOUT_MS } from '../pipeline/watchdog';

// Matches `Worktrees`: a pairing workspace is the worktree `pair-<chat id>`, live until removed.
const PLACE = `SELECT w.path FROM worktrees w JOIN worktree_sessions s ON w.id = 'pair-' || s.session_id
  WHERE s.session_id = ? AND s.discarded_at IS NULL AND w.removed_at IS NULL`;

/** The folder chat `sessionId`'s pairing workspace lives in, or null when the chat has no live workspace. */
export function pairingFolder(conn: Pick<SqlConnection, 'prepare'>, sessionId: string): string | null {
  return (conn.prepare(PLACE).get(sessionId) as { path: string } | undefined)?.path ?? null;
}

export const PAIRING_IDLE_MS = DEFAULT_IDLE_TIMEOUT_MS;

/** A watchdog that calls `onIdle` once `ms` pass with no `beat`; `stop` clears it on every way out of a reply. */
export function idleWatch(ms: number, onIdle: () => void): { beat(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const beat = (): void => {
    if (done) return;
    clearTimeout(timer);
    timer = setTimeout(() => { done = true; onIdle(); }, ms);
  };
  beat();
  return { beat, stop: () => { done = true; clearTimeout(timer); } };
}
