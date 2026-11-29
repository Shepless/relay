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
 * Deletes a chat for good: its messages and the chats of the agents that helped in it. It is the one place rows are
 * removed; everything else in the store only ever moves state. One transaction: all of it goes or none.
 *
 * The record of the work stays with its slice (stage 3, full visibility): the jobs the chats ran, their tasks, goes at
 * them, reviews, test runs, build-and-reviews, evidence and the files changed. A job still open is stopped, as nothing
 * is left to carry it on. A chat a kept job names as the one in charge of it (or of a build-and-review) stays as an
 * empty row of Relay's own that no list shows, holding only its agent's name: the store will not keep a job that
 * points at nothing.
 *
 * Files are not touched. A job's separate copy of the project is kept, still linked to its job.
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
      const now = core.clock.now();
      core.run(`UPDATE loops SET state = 'stopped', ended_at = ? WHERE run_id IN (${inRuns}) AND state = 'running'`, now, ...runs);
      core.run(`UPDATE runs SET state = 'stopped', updated_at = ?, ended_at = ? WHERE id IN (${inRuns}) AND state = 'active'`, now, now, ...runs);
    }
    // (the goes at tasks these chats worked on keep their record, without the chat)
    core.run(`UPDATE dispatches SET session_id = NULL WHERE session_id IN (${inSessions})`, ...sessions);
    for (const table of ['items', 'turns', 'drafts', 'knowledge_deliveries', 'processes']) {
      core.run(`DELETE FROM ${table} WHERE session_id IN (${inSessions})`, ...sessions);
    }
    const named = new Set([
      ...core.all<{ id: string }>(`SELECT coordinator_session_id AS id FROM runs WHERE coordinator_session_id IN (${inSessions})`, ...sessions),
      ...core.all<{ id: string }>(`SELECT caller_session_id AS id FROM loops WHERE caller_session_id IN (${inSessions})`, ...sessions),
    ].map((row) => row.id));
    // Helpers before the chats that started them
    for (const id of [...sessions].reverse()) {
      if (named.has(id)) {
        core.run("UPDATE sessions SET internal = 1, parent_session_id = NULL, state = 'stopped', updated_at = ? WHERE id = ?", core.clock.now(), id);
      } else {
        core.run('UPDATE sessions SET parent_session_id = NULL WHERE parent_session_id = ?', id);
        core.run('DELETE FROM sessions WHERE id = ?', id);
      }
    }
    for (const id of sessions) {
      core.emit({ table: 'sessions', op: 'update', id, sessionId: id });
    }
    for (const id of runs) {
      core.emit({ table: 'runs', op: 'update', id, runId: id });
    }
    return { sessions: sessions.length, runs: runs.length };
  });
}
