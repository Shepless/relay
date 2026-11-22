import type { SliceKnowledge } from '../../shared/contracts/slices';
import type { StoreCore } from '../store/StoreCore';

/**
 * The knowledge given to the agents that worked on a slice, oldest first: for each of its builds, what its
 * chat was given from the build's start on, and what each agent it handed a task to was given. Read from
 * the record of what was delivered, so it is what the agents were in fact sent, not what was meant for them.
 */
export function sliceKnowledge(core: StoreCore, runs: { id: string; coordinatorSessionId: string; createdAt: number }[], currentRunId: string | null): SliceKnowledge[] {
  const out: SliceKnowledge[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    const workers = core.all<{ sessionId: string; role: string; task: string }>(
      `SELECT d.session_id AS sessionId, t.role AS role, t.title AS task FROM dispatches d JOIN tasks t ON t.id = d.task_id
       WHERE t.run_id = ? AND d.session_id IS NOT NULL ORDER BY d.rowid`,
      run.id,
    );
    const sessions: { sessionId: string; role: SliceKnowledge['role']; task: string | null; from: number }[] = [
      { sessionId: run.coordinatorSessionId, role: 'lead', task: null, from: run.createdAt },
      ...workers.map((worker) => ({ sessionId: worker.sessionId, role: (['build', 'check', 'review'].includes(worker.role) ? worker.role : 'other') as SliceKnowledge['role'], task: worker.task, from: 0 })),
    ];
    for (const session of sessions) {
      // (an agent given two tasks in one chat is one chat: what it was given is listed once)
      if (seen.has(`${run.id}:${session.sessionId}`)) {
        continue;
      }
      seen.add(`${run.id}:${session.sessionId}`);
      const agent = core.get<{ agent: string }>('SELECT agent_name AS agent FROM sessions WHERE id = ?', session.sessionId)?.agent ?? '';
      const given = core.all<{ pack: string; hash: string; at: number; characters: number; skipped: number }>(
        `SELECT pack_name AS pack, pack_hash AS hash, delivered_at AS at, characters, skipped FROM knowledge_deliveries
         WHERE session_id = ? AND delivered_at >= ? ORDER BY delivered_at, rowid`,
        session.sessionId,
        session.from,
      );
      for (const row of given) {
        const contents = row.pack.endsWith('#contents');
        out.push({
          sessionId: session.sessionId,
          agent,
          role: session.role,
          task: session.task,
          runId: run.id,
          current: run.id === currentRunId,
          topic: contents ? row.pack.slice(0, -'#contents'.length) : row.pack,
          full: !contents,
          hash: row.hash,
          at: row.at,
          characters: row.characters,
          notResent: row.skipped,
        });
      }
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
