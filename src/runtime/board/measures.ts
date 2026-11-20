import type { Measures } from '../../shared/contracts/board';
import type { StoreCore } from '../store/StoreCore';

/** What a run cost so far, in one read of the store. Counts and times only. */
export function buildMeasures(core: StoreCore, runId: string): Measures {
  const run = core.get<{ createdAt: number; endedAt: number | null; coordinator: string }>('SELECT created_at AS createdAt, ended_at AS endedAt, coordinator_session_id AS coordinator FROM runs WHERE id = ?', runId) as { createdAt: number; endedAt: number | null; coordinator: string };
  const now = core.clock.now();
  // The run's chats: its coordinator's (from the run's start on) and its workers'
  const workers = core.all<{ id: string }>('SELECT DISTINCT session_id AS id FROM dispatches WHERE session_id IS NOT NULL AND task_id IN (SELECT id FROM tasks WHERE run_id = ?)', runId).map((row) => row.id);
  const sessions = [run.coordinator, ...workers.filter((id) => id !== run.coordinator)];
  const marks = sessions.map(() => '?').join(', ');
  const agents = core
    .all<{ agent: string; replies: number; replyMs: number | null; sentChars: number | null; preambleChars: number | null }>(
      `SELECT s.agent_name AS agent, COUNT(t.id) AS replies, SUM(COALESCE(t.ended_at, ?) - t.started_at) AS replyMs, SUM(t.sent_chars) AS sentChars, SUM(t.preamble_chars) AS preambleChars
       FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE t.session_id IN (${marks}) AND t.started_at IS NOT NULL AND t.created_at >= ?
       GROUP BY s.agent_name ORDER BY MIN(t.created_at)`,
      now,
      ...sessions,
      run.createdAt,
    )
    .map((row) => ({ agent: row.agent, replies: row.replies, replyMs: row.replyMs ?? 0, sentChars: row.sentChars ?? 0, preambleChars: row.preambleChars ?? 0 }));
  const one = <T>(sql: string, ...params: (string | number)[]) => core.get<T>(sql, ...params) as T;
  const checks = one<{ ms: number | null }>('SELECT SUM(COALESCE(ended_at, ?) - started_at) AS ms FROM checks WHERE run_id = ?', now, runId);
  const loops = one<{ tries: number | null }>('SELECT MAX(round) AS tries FROM loops WHERE run_id = ?', runId);
  const attempts = one<{ n: number }>('SELECT COUNT(*) AS n FROM dispatches WHERE task_id IN (SELECT id FROM tasks WHERE run_id = ?)', runId);
  const mail = one<{ chars: number | null }>('SELECT SUM(LENGTH(body)) AS chars FROM messages WHERE run_id = ?', runId);
  const knowledge = one<{ sent: number | null; saved: number | null }>(`SELECT SUM(characters) AS sent, SUM(characters * skipped) AS saved FROM knowledge_deliveries WHERE session_id IN (${marks})`, ...sessions);
  return {
    wallMs: (run.endedAt ?? now) - run.createdAt,
    replyMs: agents.reduce((sum, agent) => sum + agent.replyMs, 0),
    checkMs: checks.ms ?? 0,
    tries: loops.tries ?? 0,
    attempts: attempts.n,
    agents: agents.map(({ agent, replies, replyMs, sentChars }) => ({ agent, replies, replyMs, sentChars })),
    sent: {
      total: agents.reduce((sum, agent) => sum + agent.sentChars, 0),
      preamble: agents.reduce((sum, agent) => sum + agent.preambleChars, 0),
      mail: mail.chars ?? 0,
      knowledge: knowledge.sent ?? 0,
      knowledgeSaved: knowledge.saved ?? 0,
    },
  };
}
