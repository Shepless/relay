import { RUNNERS, type SessionId } from '@relay-v3/contract';
import { pairedSessionSql, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

type Conn = Pick<SqlConnection, 'prepare' | 'changed'>;
const LIVE = `parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL
  AND state <> 'closed' AND NOT ${pairedSessionSql('sessions.id')}`;

/** Resolve inside the caller's write so a failed first prompt rolls back the new conversation too. */
export function primaryLead(conn: Conn, now: () => number): SessionId {
  const found = conn.prepare(`SELECT id, ${LIVE} AS live FROM sessions WHERE is_primary_lead = 1`)
    .get() as { id: SessionId; live: number } | undefined;
  if (found?.live === 1) return found.id;
  if (found) {
    conn.prepare('UPDATE sessions SET is_primary_lead = 0 WHERE id = ?').run(found.id);
    conn.changed('sessions', found.id);
  }

  // Older projects can have an ended onboarding chat flagged and an open Lead with the owner's work.
  const legacy = conn.prepare(`SELECT id FROM sessions INDEXED BY sessions_top_active
    WHERE ${LIVE} AND lower(agent_name) = 'lead' ORDER BY updated_at DESC LIMIT 1`).get() as { id: SessionId } | undefined;
  const id = legacy?.id ?? (randomUUID() as SessionId);
  if (legacy) {
    conn.prepare("UPDATE sessions SET agent_name = 'Lead', is_primary_lead = 1 WHERE id = ?").run(id);
  } else {
    const at = now();
    conn.prepare(`INSERT INTO sessions (id, agent_name, is_primary_lead, runner_kind, state, created_at, updated_at)
      VALUES (?, 'Lead', 1, ?, 'idle', ?, ?)`).run(id, RUNNERS[0], at, at);
  }
  conn.changed('sessions', id);
  return id;
}

export function assertOtherAgent(agent: string): void {
  if (agent.trim().toLowerCase() === 'lead') throw new Error('Use the primary Lead chat or hand it over to start a new one');
}

/** Reopening an old Lead by id would bypass primary resolution. */
export function assertReopenable(conn: Conn, sessionId: string): void {
  const other = conn.prepare('SELECT agent_name FROM sessions WHERE id = ? AND is_primary_lead = 0')
    .get(sessionId) as { agent_name: string } | undefined;
  if (other) assertOtherAgent(other.agent_name);
}

export function assertClosable(conn: Conn, sessionId: string): void {
  if (conn.prepare('SELECT 1 FROM sessions WHERE id = ? AND is_primary_lead = 1').get(sessionId)) {
    throw new Error('The Lead chat cannot be closed');
  }
}
