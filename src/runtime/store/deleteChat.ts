import type { StoreCore } from './StoreCore';

/** A chat and every chat that helped in it, however deep. */
export function chatTree(core: StoreCore, sessionId: string): string[] {
  const ids = [sessionId];
  for (let at = 0; at < ids.length; at++) {
    for (const row of core.all<{ id: string }>('SELECT id FROM sessions WHERE parent_session_id = ?', ids[at])) {
      if (!ids.includes(row.id)) {
        ids.push(row.id);
      }
    }
  }
  return ids;
}

/**
 * Deletes a chat for good: its messages, the chats of the agents that helped in it, and the records
 * of the jobs it ran (tasks, tests, reviews, decisions, mail). It is the one place rows are removed;
 * everything else in the store only ever moves state. One transaction: all of it goes or none.
 *
 * Files are not touched. A job's separate copy of the project is kept and only loses its link to
 * the job, so changes that were never added to the project are still there to add or discard.
 */
export function deleteChat(core: StoreCore, sessionId: string): { sessions: number; runs: number } {
  return core.transaction(() => {
    const sessions = chatTree(core, sessionId);
    const marks = (ids: string[]) => ids.map(() => '?').join(', ');
    const inSessions = marks(sessions);
    // Every job a chat of the tree was in charge of, or asked a build, check and review in
    const runs = [
      ...new Set([
        ...core.all<{ id: string }>(`SELECT id FROM runs WHERE coordinator_session_id IN (${inSessions})`, ...sessions),
        ...core.all<{ id: string }>(`SELECT run_id AS id FROM loops WHERE caller_session_id IN (${inSessions})`, ...sessions),
      ].map((row) => row.id)),
    ];
    if (runs.length) {
      const inRuns = marks(runs);
      const tasks = `SELECT id FROM tasks WHERE run_id IN (${inRuns})`;
      core.run(`DELETE FROM reviews WHERE run_id IN (${inRuns})`, ...runs);
      core.run(`DELETE FROM checks WHERE run_id IN (${inRuns})`, ...runs);
      core.run(`DELETE FROM loops WHERE run_id IN (${inRuns})`, ...runs);
      core.run(`DELETE FROM messages WHERE run_id IN (${inRuns})`, ...runs);
      core.run(`DELETE FROM gates WHERE task_id IN (${tasks})`, ...runs);
      core.run(`DELETE FROM dispatches WHERE task_id IN (${tasks})`, ...runs);
      core.run(`DELETE FROM tasks WHERE run_id IN (${inRuns})`, ...runs);
      core.run(`UPDATE worktrees SET run_id = NULL WHERE run_id IN (${inRuns})`, ...runs);
      core.run(`DELETE FROM runs WHERE id IN (${inRuns})`, ...runs);
    }
    // (an attempt in someone else's job that one of these chats worked on keeps its record, without the chat)
    core.run(`UPDATE dispatches SET session_id = NULL WHERE session_id IN (${inSessions})`, ...sessions);
    for (const table of ['items', 'turns', 'drafts', 'knowledge_deliveries', 'processes']) {
      core.run(`DELETE FROM ${table} WHERE session_id IN (${inSessions})`, ...sessions);
    }
    // Helpers before the chats that started them
    for (const id of [...sessions].reverse()) {
      core.run('DELETE FROM sessions WHERE id = ?', id);
    }
    for (const id of sessions) {
      core.emit({ table: 'sessions', op: 'update', id, sessionId: id });
    }
    return { sessions: sessions.length, runs: runs.length };
  });
}
