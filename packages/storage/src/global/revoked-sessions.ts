import type { SqlConnection } from '../migrations/runner';

/** A logged-out cookie: the session it names and when it expires, in epoch seconds. */
export interface Revocation {
  readonly sessionId: string;
  readonly expiresAt: number;
}

/** The row holding the floor: no real session id is empty. */
const FLOOR_ID = '';

/**
 * The `revoked_sessions` table. Beside the revocations it keeps a floor: cookies expiring at or before it are refused,
 * because revocations that old were dropped to keep the list bounded. Not a view of any screen, so writes are not announced.
 */
export class RevokedSessions {
  constructor(private readonly conn: SqlConnection) {}

  /** Everything still in force at `nowSec`; what has expired is deleted. */
  load(nowSec: number): { revoked: Revocation[]; refusedThrough: number } {
    this.prune(nowSec);
    const rows = this.conn.prepare('SELECT session_id AS sessionId, expires_at AS expiresAt FROM revoked_sessions').all() as unknown as Revocation[];
    return {
      revoked: rows.filter((row) => row.sessionId !== FLOOR_ID),
      refusedThrough: rows.find((row) => row.sessionId === FLOOR_ID)?.expiresAt ?? 0,
    };
  }

  /** Records `revocation`; an `evicted` one is deleted and the floor raised to cover it, all in one transaction. */
  save(revocation: Revocation, nowSec: number, evicted?: Revocation): void {
    this.conn.transaction(() => {
      this.prune(nowSec);
      const upsert = this.conn.prepare(`INSERT INTO revoked_sessions (session_id, expires_at) VALUES (?, ?)
        ON CONFLICT (session_id) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at)`);
      upsert.run(revocation.sessionId, revocation.expiresAt);
      if (!evicted) return;
      this.conn.prepare('DELETE FROM revoked_sessions WHERE session_id = ?').run(evicted.sessionId);
      upsert.run(FLOOR_ID, evicted.expiresAt);
    });
  }

  private prune(nowSec: number): void {
    this.conn.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(nowSec);
  }
}
